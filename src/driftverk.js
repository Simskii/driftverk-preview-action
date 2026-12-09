// Minimal client for the Driftverk control-plane API.
import { safeUrl } from './comment.js';
import { wrapFetchError } from './network.js';

export class DriftverkError extends Error {
  constructor(message, { status, code, environmentId } = {}) {
    super(message);
    this.name = 'DriftverkError';
    this.status = status;
    this.code = code;
    this.environmentId = environmentId;
  }
}

export function createClient({ apiUrl, apiKey, fetch, requestTimeoutMs = 30_000 }) {
  const origin = new URL(apiUrl).origin;

  async function request(method, path, { body, idempotencyKey, phase } = {}) {
    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const url = origin + path;
    let response;
    let text;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw wrapFetchError(error, { phase, url, status: response?.status });
    }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, ok: response.ok, json };
  }

  return { request };
}

export function apiError(action, response) {
  const error = response.json?.error ?? {};
  const detail = [error.code, error.message].filter(Boolean).join(': ');
  return new DriftverkError(
    `${action} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    { status: response.status, code: error.code },
  );
}

// Lists all environments, following next_cursor when the API paginates.
export async function listEnvironments(client, { phase } = {}) {
  const environments = [];
  let cursor = '';
  for (let page = 0; page < 100; page++) {
    const path = '/v1/environments' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');
    const response = await client.request('GET', path, { phase });
    if (!response.ok) throw apiError('Listing environments', response);
    environments.push(...(response.json?.data ?? []));
    cursor = response.json?.next_cursor;
    if (!cursor) break;
  }
  return environments;
}

// Returns the live environment claimed with this key (optionally scoped to a project setup), or null.
export function matchPreviewEnvironment(environments, { key, projectSetup } = {}) {
  const matches = environments.filter(env =>
    env.preview_claim_key === key
    && (!projectSetup || env.preview_template_id === projectSetup)
    && env.state !== 'deleted');
  if (matches.length > 1) {
    throw new DriftverkError(`Found ${matches.length} environments for preview ${key}; expected at most one`);
  }
  return matches[0] ?? null;
}

// Returns the live environment claimed with this key for this project setup, or null.
export async function findPreviewEnvironment(client, { key, projectSetup, phase }) {
  const environments = await listEnvironments(client, { phase });
  return matchPreviewEnvironment(environments, { key, projectSetup });
}

export async function keepAliveEnvironment(client, id, { idempotencyKey, phase = 'keep-alive' } = {}) {
  return client.request('POST', `/v1/environments/${encodeURIComponent(id)}/keep-alive`, {
    idempotencyKey,
    phase,
  });
}

export async function getEnvironment(client, id, { phase } = {}) {
  const response = await client.request('GET', `/v1/environments/${encodeURIComponent(id)}`, { phase });
  if (!response.ok) throw apiError('Reading environment', response);
  return response.json?.data ?? {};
}

// Failure details from an environment record, as label/value pairs.
export function environmentDetails(env) {
  const details = [];
  if (!env) return details;
  if (env.error_message) details.push(['error_message', env.error_message]);
  if (env.blocked_reason) details.push(['blocked_reason', env.blocked_reason]);
  const failed = env.last_failed_operation;
  if (failed && (failed.operation || failed.error_message)) {
    details.push(['last_failed_operation', [failed.operation, failed.error_message].filter(Boolean).join(': ')]);
  }
  return details;
}

// A public URL from a GET environment record. Prefers env.preview_url when present and safe;
// otherwise falls back to preview_urls filtered by public_ports (an unlisted preview_port requires a signed grant).
export function environmentPublicUrl(env) {
  const primary = safeUrl(env?.preview_url);
  if (primary) return primary;
  if (!Array.isArray(env?.preview_urls) || !Array.isArray(env?.public_ports)) return '';
  const publicPorts = new Set(env.public_ports.map(Number));
  const publicUrls = env.preview_urls
    .map(entry => ({ port: Number(entry?.port), url: safeUrl(entry?.url) }))
    .filter(entry => entry.url && publicPorts.has(entry.port));
  const preferredPort = env.preview_default_port != null ? Number(env.preview_default_port) : null;
  const main = (preferredPort != null ? publicUrls.find(entry => entry.port === preferredPort) : null)
    ?? (env.preview_port != null ? publicUrls.find(entry => entry.port === Number(env.preview_port)) : null);
  return main?.url ?? publicUrls[0]?.url ?? '';
}

// Public { port, url } entries from the claim map and/or GET environment array.
export function environmentPublicLinks(claim, env) {
  const byPort = new Map();
  const hasPublicPorts = Array.isArray(env?.public_ports);
  const publicPorts = hasPublicPorts ? new Set(env.public_ports.map(Number)) : null;

  if (Array.isArray(env?.preview_urls) && hasPublicPorts) {
    for (const entry of env.preview_urls) {
      const port = Number(entry?.port);
      if (!Number.isInteger(port) || port <= 0 || !publicPorts.has(port)) continue;
      const url = safeUrl(entry?.url);
      if (url) byPort.set(port, url);
    }
  }

  if (claim?.preview_urls && typeof claim.preview_urls === 'object' && !Array.isArray(claim.preview_urls)) {
    for (const [rawPort, rawUrl] of Object.entries(claim.preview_urls)) {
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port <= 0) continue;
      if (hasPublicPorts && !publicPorts.has(port)) continue;
      const url = safeUrl(rawUrl);
      if (url && !byPort.has(port)) byPort.set(port, url);
    }
  }

  return [...byPort.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([port, url]) => ({ port, url }));
}
