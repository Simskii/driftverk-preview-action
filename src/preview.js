// Core claim / wait / cleanup flow. Everything external (fetch, time, GitHub) is injected.
import { redact } from './redact.js';
import {
  DriftverkError, apiError, createClient, environmentDetails, environmentPublicUrl,
  findPreviewEnvironment, getEnvironment,
} from './driftverk.js';
import { upsertComment, commentBody } from './comment.js';

export const POLL_INTERVAL_MS = 2_000;
export const CLEANUP_PENDING_RETRIES = 12;
export const CLEANUP_PENDING_DELAY_MS = 5_000;
const FAILED_STATES = new Set(['failed', 'degraded', 'deleted']);

export function previewKey(repositoryId, prNumber) {
  const key = `gh-${repositoryId}-pr-${prNumber}`;
  if (!/^gh-[0-9]+-pr-[1-9][0-9]*$/.test(key)) throw new Error(`Invalid preview key: ${key}`);
  return key;
}

// A plain integer means minutes; "12m" is also accepted.
export function parseTimeoutMinutes(value) {
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*m?\s*$/i.exec(String(value ?? ''));
  const minutes = match ? Number(match[1]) : NaN;
  if (!(minutes > 0)) throw new Error(`Invalid timeout "${value}": use a number of minutes such as 12 or 12m`);
  return minutes;
}

export async function claimAndWait({ client, key, projectSetup, idempotencyKey, timeoutMs, sleep, now, log, secrets = [] }) {
  const claimPath = `/v1/project-setups/${encodeURIComponent(projectSetup)}/prepared-preview/claim`;
  let response;
  for (let attempt = 1; ; attempt++) {
    response = await client.request('POST', claimPath, { body: { name: key }, idempotencyKey });
    const code = response.json?.error?.code;
    if (response.status === 409 && code === 'preview_cleanup_pending' && attempt < CLEANUP_PENDING_RETRIES) {
      log.info(`Previous preview is still being deleted; retrying claim (attempt ${attempt + 1}/${CLEANUP_PENDING_RETRIES})`);
      await sleep(CLEANUP_PENDING_DELAY_MS);
      continue;
    }
    break;
  }

  if (response.status === 409 && response.json?.error?.code === 'preview_failed') {
    const error = new DriftverkError(response.json.error.message || 'The preview environment failed', { status: 409, code: 'preview_failed' });
    try {
      const found = await findPreviewEnvironment(client, { key, projectSetup });
      if (found) {
        error.environmentId = found.id ?? found.environment_id;
        error.environment = await getEnvironment(client, error.environmentId);
      }
    } catch (lookupError) {
      log.warning(`Could not read details for the failed preview: ${redact(lookupError?.message ?? lookupError, secrets)}`);
    }
    throw error;
  }
  if (!response.ok) throw apiError('Claiming preview', response);

  const claim = response.json?.data ?? {};
  const environmentId = claim.environment_id;
  if (!environmentId) throw new DriftverkError('Claim response did not include environment_id');
  log.info(`Claimed environment ${environmentId} (source: ${claim.source ?? 'unknown'})`);

  const deadline = now() + timeoutMs;
  for (;;) {
    const env = await getEnvironment(client, environmentId);
    if (env.state === 'running' && !env.active_operation) {
      return { environmentId, url: claim.preview_url || environmentPublicUrl(env) };
    }
    if (FAILED_STATES.has(env.state) || env.desired_state === 'deleted') {
      throw Object.assign(
        new DriftverkError(`Preview environment is ${env.desired_state === 'deleted' && !FAILED_STATES.has(env.state) ? 'being deleted' : env.state}`),
        { environmentId, environment: env },
      );
    }
    if (now() >= deadline) {
      throw Object.assign(
        new DriftverkError(`Preview wake timed out after ${Math.round(timeoutMs / 60_000 * 100) / 100} minutes (state: ${env.state ?? 'unknown'})`),
        { environmentId, environment: env },
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function cleanup({ client, key, projectSetup, idempotencyKey, log }) {
  const env = await findPreviewEnvironment(client, { key, projectSetup });
  if (!env) {
    log.info(`No preview environment found for ${key}; nothing to delete`);
    return { environmentId: '', deleted: false };
  }
  const environmentId = env.id ?? env.environment_id;
  const response = await client.request('DELETE', `/v1/environments/${encodeURIComponent(environmentId)}`, { idempotencyKey });
  if (response.status === 404) {
    log.info(`Environment ${environmentId} is already gone`);
    return { environmentId, deleted: false };
  }
  if (!response.ok) throw apiError('Deleting preview', response);
  log.info(`Deletion of environment ${environmentId} requested`);
  return { environmentId, deleted: true };
}

// Runs the action. Returns { outcome, url, environmentId, error }; never throws.
export async function run({ inputs, context, octokit, fetch, sleep, now, log }) {
  const secrets = [inputs.apiKey, inputs.githubToken];
  const result = { outcome: 'failed', url: '', environmentId: '', error: '' };
  const pr = context.payload?.pull_request;
  if (!pr) {
    result.error = 'This action only runs on pull_request events';
    return result;
  }
  const { owner, repo } = context.repo;
  if (pr.head?.repo?.full_name !== `${owner}/${repo}`) {
    log.notice('Skipping Driftverk preview for a pull request from a fork');
    result.outcome = 'skipped';
    return result;
  }

  try {
    const key = previewKey(context.payload.repository?.id, pr.number);
    const client = createClient({ apiUrl: inputs.apiUrl, apiKey: inputs.apiKey, fetch });
    const { data: current } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr.number });
    const suffix = `${context.runId}-${context.runAttempt}-${pr.number}`;

    if (current.state === 'closed') {
      const { environmentId, deleted } = await cleanup({
        client, key, projectSetup: inputs.projectSetup, idempotencyKey: `preview-down-${suffix}`, log,
      });
      Object.assign(result, { outcome: deleted ? 'deleted' : 'absent', environmentId });
    } else {
      const { environmentId, url } = await claimAndWait({
        client, key, projectSetup: inputs.projectSetup, idempotencyKey: `preview-claim-${suffix}`,
        timeoutMs: inputs.timeoutMs, sleep, now, log, secrets,
      });
      Object.assign(result, { outcome: 'ready', environmentId, url });
    }
  } catch (error) {
    const parts = [redact(error?.message ?? error, secrets)];
    for (const [label, value] of environmentDetails(error?.environment)) {
      const clean = redact(value, secrets);
      log.error(`${label}: ${clean}`);
      parts.push(`${label}: ${clean}`);
    }
    Object.assign(result, { outcome: 'failed', error: parts.join('; '), environmentId: error?.environmentId ?? '' });
  }

  try {
    const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
    await upsertComment(octokit, { owner, repo, issueNumber: pr.number, body: commentBody(result, runUrl) });
  } catch (error) {
    log.warning(`Could not update the pull request comment: ${redact(error?.message ?? error, secrets)}`);
  }
  return result;
}
