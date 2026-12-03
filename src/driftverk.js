// Minimal client for the Driftverk control-plane API.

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

  async function request(method, path, { body, idempotencyKey } = {}) {
    const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const response = await fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const text = await response.text();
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
export async function listEnvironments(client) {
  const environments = [];
  let cursor = '';
  for (let page = 0; page < 100; page++) {
    const path = '/v1/environments' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');
    const response = await client.request('GET', path);
    if (!response.ok) throw apiError('Listing environments', response);
    environments.push(...(response.json?.data ?? []));
    cursor = response.json?.next_cursor;
    if (!cursor) break;
  }
  return environments;
}

// Returns the live environment claimed with this key for this project setup, or null.
export async function findPreviewEnvironment(client, { key, projectSetup }) {
  const matches = (await listEnvironments(client)).filter(env =>
    env.preview_claim_key === key && env.preview_template_id === projectSetup && env.state !== 'deleted');
  if (matches.length > 1) {
    throw new DriftverkError(`Found ${matches.length} environments for preview ${key}; expected at most one`);
  }
  return matches[0] ?? null;
}

export async function getEnvironment(client, id) {
  const response = await client.request('GET', `/v1/environments/${encodeURIComponent(id)}`);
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

// A public URL from a GET environment record (preview_urls is an array of {port, url}).
// Only ports in public_ports are public; an unlisted preview_port requires a signed grant.
export function environmentPublicUrl(env) {
  if (!Array.isArray(env?.preview_urls) || !Array.isArray(env?.public_ports)) return '';
  const publicPorts = new Set(env.public_ports);
  const publicUrls = env.preview_urls.filter(entry => entry?.url && publicPorts.has(entry.port));
  const main = env.preview_port != null ? publicUrls.find(entry => entry.port === env.preview_port) : null;
  return main?.url ?? publicUrls[0]?.url ?? '';
}
