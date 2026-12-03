// Core claim / wait / command / cleanup flow. Everything external (fetch, time, GitHub) is injected.
import { redact } from './redact.js';
import {
  DriftverkError, apiError, createClient, environmentDetails, environmentPublicLinks,
  environmentPublicUrl, findPreviewEnvironment, getEnvironment,
} from './driftverk.js';
import {
  MARKER, commentBody, normalizeMarker, normalizeMarkerPrefix, parsePortLabels, safeUrl, upsertComment,
} from './comment.js';
import { prepareUpdateCommand, runExecution } from './execution.js';
import { parseArtifactConfig, resolveArtifactUrl } from './artifact.js';
import { withNetworkRetry } from './network.js';

export const POLL_INTERVAL_MS = 2_000;
export const WAIT_PROGRESS_LOG_INTERVAL_MS = 30_000;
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

export function parseBoolean(value, defaultValue) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null || String(value).trim() === '') return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid boolean "${value}": use true or false`);
}

function parseSequence(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

// Best-effort lookup of environment failure details; never throws.
async function readEnvironmentDetails({ client, environmentId, key, projectSetup, fallbackEnv, log, secrets = [] }) {
  try {
    if (environmentId) {
      return { environmentId, environment: await getEnvironment(client, environmentId) };
    }
    const found = await findPreviewEnvironment(client, { key, projectSetup });
    if (!found) return { environmentId: '', environment: null };
    const id = found.id ?? found.environment_id ?? '';
    if (!id) return { environmentId: '', environment: found };
    return { environmentId: id, environment: await getEnvironment(client, id) };
  } catch (lookupError) {
    log.warning(`Could not read details for the failed preview: ${redact(lookupError?.message ?? lookupError, secrets)}`);
    return { environmentId: environmentId || '', environment: fallbackEnv ?? null };
  }
}

export async function claimAndWait({
  client, key, projectSetup, idempotencyKey, timeoutMs, sequence, revision, sleep, now, log, secrets = [],
}) {
  const deadline = now() + timeoutMs;
  const claimPath = `/v1/project-setups/${encodeURIComponent(projectSetup)}/prepared-preview/claim`;
  const claimBody = { name: key };
  if (sequence != null) claimBody.sequence = sequence;
  if (revision) claimBody.revision = revision;

  log.info('phase: claim');
  let response;
  for (let attempt = 1; ; attempt++) {
    response = await withNetworkRetry({
      phase: 'claim',
      deadline,
      sleep,
      now,
      log,
      fn: () => client.request('POST', claimPath, { body: claimBody, idempotencyKey, phase: 'claim' }),
    });
    const code = response.json?.error?.code;
    if (response.status === 409 && code === 'preview_cleanup_pending' && attempt < CLEANUP_PENDING_RETRIES) {
      log.info(`Previous preview is still being deleted; retrying claim (attempt ${attempt + 1}/${CLEANUP_PENDING_RETRIES})`);
      await sleep(CLEANUP_PENDING_DELAY_MS);
      continue;
    }
    break;
  }

  if (response.status === 409 && response.json?.error?.code === 'preview_superseded') {
    throw new DriftverkError(
      response.json.error.message || 'A newer preview run has already claimed this preview',
      { status: 409, code: 'preview_superseded' },
    );
  }
  if (response.status === 409 && response.json?.error?.code === 'preview_failed') {
    const error = new DriftverkError(response.json.error.message || 'The preview environment failed', { status: 409, code: 'preview_failed' });
    const details = await readEnvironmentDetails({ client, key, projectSetup, log, secrets });
    if (details.environmentId) error.environmentId = details.environmentId;
    if (details.environment) error.environment = details.environment;
    throw error;
  }
  if (!response.ok) {
    const error = apiError('Claiming preview', response);
    const details = await readEnvironmentDetails({ client, key, projectSetup, log, secrets });
    if (details.environmentId) error.environmentId = details.environmentId;
    if (details.environment) error.environment = details.environment;
    throw error;
  }

  const claim = response.json?.data ?? {};
  const environmentId = claim.environment_id;
  if (!environmentId) throw new DriftverkError('Claim response did not include environment_id');
  log.info(`Claimed environment ${environmentId} (source: ${claim.source ?? 'unknown'})`);

  log.info('phase: wait-poll');
  let lastEnv = null;
  let lastProgressLog = now();
  for (;;) {
    let env;
    try {
      env = await withNetworkRetry({
        phase: 'wait-poll',
        deadline,
        sleep,
        now,
        log,
        fn: () => getEnvironment(client, environmentId, { phase: 'wait-poll' }),
      });
    } catch (error) {
      error.environmentId = environmentId;
      const details = await readEnvironmentDetails({ client, environmentId, fallbackEnv: lastEnv, log, secrets });
      if (details.environment) error.environment = details.environment;
      throw error;
    }
    lastEnv = env;

    if (env.state === 'running' && !env.active_operation) {
      log.info('phase: wait-poll done, state=running');
      const links = environmentPublicLinks(claim, env);
      const url = safeUrl(claim.preview_url) || environmentPublicUrl(env) || links[0]?.url || '';
      return { environmentId, url, links, environment: env, deadline };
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
    if (now() - lastProgressLog >= WAIT_PROGRESS_LOG_INTERVAL_MS) {
      log.info(`phase: wait-poll (state=${env.state ?? 'unknown'}, active_operation=${env.active_operation || 'none'})`);
      lastProgressLog = now();
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

export async function cleanup({ client, key, projectSetup, idempotencyKey, log, secrets = [] }) {
  log.info('phase: cleanup');
  const env = await findPreviewEnvironment(client, { key, projectSetup, phase: 'cleanup' });
  if (!env) {
    log.info(`No preview environment found for ${key}; nothing to delete`);
    return { environmentId: '', deleted: false };
  }
  const environmentId = env.id ?? env.environment_id;
  const response = await client.request('DELETE', `/v1/environments/${encodeURIComponent(environmentId)}`, { idempotencyKey, phase: 'cleanup' });
  if (response.status === 404) {
    log.info(`Environment ${environmentId} is already gone`);
    return { environmentId, deleted: false };
  }
  if (!response.ok) {
    const error = apiError('Deleting preview', response);
    error.environmentId = environmentId;
    const details = await readEnvironmentDetails({ client, environmentId, fallbackEnv: env, log, secrets });
    if (details.environment) error.environment = details.environment;
    throw error;
  }
  log.info(`Deletion of environment ${environmentId} requested`);
  return { environmentId, deleted: true };
}

// Runs the action. Returns { outcome, url, environmentId, error }; never throws.
export async function run({ inputs, context, octokit, fetch, sleep, now, log, setSecret = () => {} }) {
  const secrets = [inputs.apiKey, inputs.githubToken];
  const result = { outcome: 'failed', url: '', environmentId: '', error: '' };

  const apiKey = String(inputs.apiKey ?? '').trim();
  let skipIfMissingKey = false;
  try {
    skipIfMissingKey = parseBoolean(inputs.skipIfMissingKey, false);
  } catch (error) {
    result.error = redact(error?.message ?? error, secrets);
    return result;
  }
  if (skipIfMissingKey && !apiKey) {
    log.notice('Skipping Driftverk preview because api-key is not set');
    result.outcome = 'skipped';
    return result;
  }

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
  if (!apiKey) {
    result.error = 'Input required and not supplied: api-key';
    return result;
  }

  let commentEnabled = true;
  let commentMarker = MARKER;
  let commentMarkerPrefix = '';
  let commentTemplate = '';
  let portLabels = new Map();
  let links = [];
  let headSha = '';
  let key = '';

  try {
    commentEnabled = parseBoolean(inputs.comment, true);
    commentMarker = normalizeMarker(inputs.commentMarker);
    commentMarkerPrefix = normalizeMarkerPrefix(inputs.commentMarkerPrefix);
    commentTemplate = inputs.commentTemplate ?? '';
    portLabels = parsePortLabels(inputs.portLabels);

    key = previewKey(context.payload.repository?.id, pr.number);
    const client = createClient({ apiUrl: inputs.apiUrl, apiKey, fetch });
    const { data: current } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr.number });
    headSha = current.head?.sha ?? '';
    const suffix = `${context.runId}-${context.runAttempt}-${pr.number}`;

    if (current.state === 'closed') {
      const { environmentId, deleted } = await cleanup({
        client, key, projectSetup: inputs.projectSetup, idempotencyKey: `preview-down-${suffix}`, log, secrets,
      });
      Object.assign(result, { outcome: deleted ? 'deleted' : 'absent', environmentId });
    } else {
      const rawCommand = inputs.command ?? '';
      const hasCommand = String(rawCommand).trim() !== '';
      const repoDir = String(inputs.repoDir ?? '').trim();
      const artifactConfig = parseArtifactConfig({
        artifactId: inputs.artifactId,
        artifactName: inputs.artifactName,
        artifactEnv: inputs.artifactEnv,
      });
      if (artifactConfig && !hasCommand) {
        throw new Error('artifact-id and artifact-name require the command input');
      }
      const script = hasCommand ? prepareUpdateCommand({ command: String(rawCommand), headSha, repoDir }) : '';
      const sequence = hasCommand ? parseSequence(context.runId) : null;

      const claimed = await claimAndWait({
        client,
        key,
        projectSetup: inputs.projectSetup,
        idempotencyKey: `preview-claim-${suffix}`,
        timeoutMs: inputs.timeoutMs,
        sequence: hasCommand ? sequence : null,
        revision: hasCommand ? headSha : '',
        sleep,
        now,
        log,
        secrets,
      });
      links = claimed.links;

      if (hasCommand) {
        try {
          let finalScript = script;
          if (artifactConfig) {
            const artifactUrl = await resolveArtifactUrl({
              config: artifactConfig,
              apiUrl: context.apiUrl || 'https://api.github.com',
              owner,
              repo,
              runId: context.runId,
              githubToken: inputs.githubToken,
              fetch,
              setSecret,
              secrets,
              log,
            });
            finalScript = prepareUpdateCommand({
              command: String(rawCommand),
              headSha,
              repoDir,
              envExports: [[artifactConfig.envName, artifactUrl]],
            });
          }
          await runExecution({
            client,
            environmentId: claimed.environmentId,
            environment: claimed.environment,
            script: finalScript,
            repoDir,
            sequence,
            idempotencyKey: `preview-exec-${suffix}`,
            deadline: claimed.deadline,
            sleep,
            now,
            log,
            secrets,
          });
        } catch (execError) {
          if (!(execError instanceof DriftverkError && execError.code === 'preview_superseded')) {
            execError.environmentId = claimed.environmentId;
            const details = await readEnvironmentDetails({
              client, environmentId: claimed.environmentId, fallbackEnv: claimed.environment, log, secrets,
            });
            if (details.environment) execError.environment = details.environment;
          }
          throw execError;
        }
      }

      Object.assign(result, { outcome: 'ready', environmentId: claimed.environmentId, url: claimed.url });
    }
  } catch (error) {
    if (error instanceof DriftverkError && error.code === 'preview_superseded') {
      log.notice(`Preview ${key} was superseded by a newer run`);
      Object.assign(result, { outcome: 'superseded', environmentId: error.environmentId ?? '', error: '' });
      return result;
    }
    const parts = [redact(error?.message ?? error, secrets)];
    if (Array.isArray(error?.outputTail) && error.outputTail.length > 0) {
      let tail = error.outputTail.join(' | ');
      if (tail.length > 1_200) tail = tail.slice(-1_200);
      log.error(`output: ${tail}`);
      parts.push(`output: ${tail}`);
    }
    for (const [label, value] of environmentDetails(error?.environment)) {
      const clean = redact(value, secrets);
      log.error(`${label}: ${clean}`);
      parts.push(`${label}: ${clean}`);
    }
    Object.assign(result, { outcome: 'failed', error: parts.join('; '), environmentId: error?.environmentId ?? '' });
  }

  if (commentEnabled) {
    try {
      const runUrl = `${context.serverUrl}/${owner}/${repo}/actions/runs/${context.runId}`;
      const body = commentBody(result, runUrl, {
        marker: commentMarker,
        template: commentTemplate,
        links,
        portLabels,
        sha: headSha,
      });
      await upsertComment(octokit, {
        owner,
        repo,
        issueNumber: pr.number,
        body,
        marker: commentMarker,
        markerPrefix: commentMarkerPrefix,
        sha: headSha,
      });
    } catch (error) {
      log.warning(`Could not update the pull request comment: ${redact(error?.message ?? error, secrets)}`);
    }
  }
  return result;
}
