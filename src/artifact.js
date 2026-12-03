// Resolves a short-lived GitHub Actions artifact download URL for the command step.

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

async function findRunArtifactId({ apiUrl, owner, repo, runId, name, githubToken, fetch }) {
  const base = apiUrl.replace(/\/+$/, '');
  const matches = [];
  let seen = 0;
  for (let page = 1; page <= MAX_ARTIFACT_PAGES; page++) {
    const url = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/artifacts?per_page=100&page=${page}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Listing workflow run artifacts failed: HTTP ${response.status}`);
    }
    const text = await response.text();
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
  config, apiUrl, owner, repo, runId, githubToken, fetch, setSecret, secrets,
}) {
  const base = (apiUrl || 'https://api.github.com').replace(/\/+$/, '');
  const id = config.id || await findRunArtifactId({
    apiUrl: base, owner, repo, runId, name: config.name, githubToken, fetch,
  });

  const download = await fetch(
    `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${encodeURIComponent(id)}/zip`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${githubToken}`, Accept: 'application/vnd.github+json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  const artifactURL = download.headers?.get?.('location');
  if (download.status !== 302 || !artifactURL?.startsWith('https://')) {
    throw new Error(`Artifact download URL unavailable: HTTP ${download.status}`);
  }
  if (typeof setSecret === 'function') setSecret(artifactURL);
  if (Array.isArray(secrets)) secrets.push(artifactURL);
  return artifactURL;
}
