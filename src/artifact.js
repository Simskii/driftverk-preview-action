// Resolves a short-lived GitHub Actions artifact download URL for the command step.
import { urlHostPath, wrapFetchError } from './network.js';

export const DEFAULT_ARTIFACT_ENV = 'PREVIEW_CLIENT_ARTIFACT_URL';
const ARTIFACT_ID_RE = /^[1-9][0-9]*$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ARTIFACT_PAGES = 50;
const REQUEST_TIMEOUT_MS = 30_000;

export function parseArtifactConfig({ artifactId, artifactName, artifactEnv } = {}) {
  const id = String(artifactId ?? '').trim();
  const name = String(artifactName ?? '').trim();
  if (!id && !name) return null;
  if (id && !ARTIFACT_ID_RE.test(id)) {
    throw new Error(`Invalid artifact-id "${id}": must be a positive integer`);
  }
  const envName = String(artifactEnv ?? '').trim() || DEFAULT_ARTIFACT_ENV;
  if (!ENV_NAME_RE.test(envName)) {
    throw new Error(`Invalid artifact-env "${envName}": must match /^[A-Za-z_][A-Za-z0-9_]*$/`);
  }
  return { id, name: id ? '' : name, envName };
}

async function findRunArtifactId({ apiUrl, owner, repo, runId, name, githubToken, fetch, log }) {
  const base = apiUrl.replace(/\/+$/, '');
  log?.info('phase: artifact-list');
  const matches = [];
  let seen = 0;
  for (let page = 1; page <= MAX_ARTIFACT_PAGES; page++) {
    const url = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/artifacts?per_page=100&page=${page}`;
    let response;
    let text;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Listing workflow run artifacts failed: HTTP ${response.status}`);
      }
      text = await response.text();
    } catch (error) {
      if (response && !response.ok) throw error;
      throw wrapFetchError(error, { phase: 'artifact-list', url, status: response?.status });
    }
    const json = text ? JSON.parse(text) : {};
    const items = Array.isArray(json?.artifacts) ? json.artifacts : [];
    for (const item of items) {
      if (item?.name === name) matches.push(item);
    }
    seen += items.length;
    const total = typeof json?.total_count === 'number' ? json.total_count : null;
    if (items.length === 0 || items.length < 100 || (total !== null && seen >= total)) break;
  }
  if (matches.length === 0) {
    throw new Error(`Artifact "${name}" not found in this workflow run`);
  }
  matches.sort((a, b) => {
    const diff = (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
    return diff !== 0 ? diff : Number(b.id || 0) - Number(a.id || 0);
  });
  const id = String(matches[0].id ?? '');
  if (!ARTIFACT_ID_RE.test(id)) {
    throw new Error(`Artifact "${name}" did not include a valid id`);
  }
  return id;
}

export async function resolveArtifactUrl({
  config, apiUrl, owner, repo, runId, githubToken, fetch, setSecret, secrets, log,
}) {
  const base = (apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const id = config.id || await findRunArtifactId({
    apiUrl: base, owner, repo, runId, name: config.name, githubToken, fetch, log,
  });

  log?.info('phase: artifact-lookup');
  const zipUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${encodeURIComponent(id)}/zip`;
  let download;
  try {
    download = await fetch(zipUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw wrapFetchError(error, { phase: 'artifact-lookup', url: zipUrl });
  }
  if (download.type === 'opaqueredirect' || download.status === 0) {
    throw new Error(
      `artifact-lookup (${urlHostPath(zipUrl)}): redirect Location header is unreadable (response type: ${download.type || 'unknown'}, HTTP ${download.status})`,
    );
  }
  const artifactURL = download.headers?.get?.('location');
  if (download.status !== 302 || !artifactURL?.startsWith('https://')) {
    throw new Error(`Artifact download URL unavailable: HTTP ${download.status}`);
  }
  if (typeof setSecret === 'function') setSecret(artifactURL);
  if (Array.isArray(secrets)) secrets.push(artifactURL);
  return artifactURL;
}
