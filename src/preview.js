// Core claim / wait / command / cleanup flow. Everything external (fetch, time, GitHub) is injected.
import { redact } from './redact.js';
import {
  DriftverkError, apiError, createClient, environmentDetails, environmentPublicLinks,
  environmentPublicUrl, findPreviewEnvironment, getEnvironment,
} from './driftverk.js';
import {
  MARKER, commentBody, normalizeMarker, normalizeMarkerPrefix, parsePortLabels, safeUrl, upsertComment,
} from './comment.js';
import { FULL_SHA_RE, prepareUpdateCommand, runExecution } from './execution.js';
import { parseArtifactConfig, resolveArtifactUrl } from './artifact.js';
import { withNetworkRetry } from './network.js';
import { runKeepAlive } from './keep-alive.js';

export const POLL_INTERVAL_MS = 2_000;
export const WAIT_PROGRESS_LOG_INTERVAL_MS = 30_000;
export const CLEANUP_PENDING_RETRIES = 12;
export const CLEANUP_PENDING_DELAY_MS = 5_000;
const FAILED_STATES = new Set(['failed', 'degraded', 'deleted']);
const CUSTOM_KEY_RE = /^[a-z0-9-]{1,63}$/;
const ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$/;
const ALLOWED_CPU = new Set([1, 2, 4, 8]);
const ALLOWED_MEMORY_GB = new Set([1, 2, 4, 8, 16]);
const PLAIN_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const NUMBER_WITH_UNIT_RE = /^[0-9]+(?:\.[0-9]+)?\s*[a-zA-Z]+$/;

export function previewKey(repositoryId, prNumber) {
  const key = `gh-${repositoryId}-pr-${prNumber}`;
  if (!/^gh-[0-9]+-pr-[1-9][0-9]*$/.test(key)) throw new Error(`Invalid preview key: ${key}`);
  return key;
}

export function parseKey(value) {
  if (value === undefined || value === null) return '';
  const key = String(value).trim();
  if (!key) return '';
  if (!CUSTOM_KEY_RE.test(key)) {
    throw new Error(`Invalid key "${key}": use lowercase letters, digits, and hyphens (max 63 characters)`);
  }
  return key;
}

export function parseAlias(value) {
  if (value === undefined || value === null) return '';
  const alias = String(value).trim();
  if (!alias) return '';
  if (!ALIAS_RE.test(alias)) {
    throw new Error(
      `Invalid alias "${alias}": use 1-57 lowercase letters, digits, or hyphens, and do not start or end with a hyphen`,
    );
  }
  return alias;
}

export function parseCpu(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (NUMBER_WITH_UNIT_RE.test(raw)) {
    throw new Error(`Invalid cpu "${raw}": omit units and use a plain integer vCPU count (1, 2, 4, or 8)`);
  }
  if (!PLAIN_INT_RE.test(raw)) {
    throw new Error(`Invalid cpu "${raw}": use a plain integer vCPU count (1, 2, 4, or 8)`);
  }
  const cpu = Number(raw);
  if (!ALLOWED_CPU.has(cpu)) {
    throw new Error(`Invalid cpu "${raw}": allowed values are 1, 2, 4, or 8 vCPU`);
  }
  return cpu;
}

export function parseMemory(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (NUMBER_WITH_UNIT_RE.test(raw)) {
    throw new Error(`Invalid memory "${raw}": omit units and use a plain integer in GB (1, 2, 4, 8, or 16)`);
  }
  if (!PLAIN_INT_RE.test(raw)) {
    throw new Error(`Invalid memory "${raw}": use a plain integer in GB (1, 2, 4, 8, or 16)`);
  }
  const memoryGb = Number(raw);
  if (!ALLOWED_MEMORY_GB.has(memoryGb)) {
    throw new Error(`Invalid memory "${raw}": allowed values are 1, 2, 4, 8, or 16 GB`);
  }
  return memoryGb;
}

function parseOptionalBoolean(name, value) {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Invalid ${name} "${raw}": use true or false`);
}

export function parsePersistent(value) {
  return parseOptionalBoolean('persistent', value);
}

export function parsePublic(value) {
  return parseOptionalBoolean('public', value);
}

export function parseKeys(value) {
  if (value === undefined || value === null) return [];
  const lines = Array.isArray(value) ? value : String(value).split(/\r?\n/);
  const keys = [];
  const seen = new Set();
  for (const line of lines) {
    const trimmed = String(line ?? '').trim();
    if (!trimmed) continue;
    const key = parseKey(trimmed);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

export function parseOperation(value) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'up' || normalized === 'down' || normalized === 'keep-alive') return normalized;
  throw new Error(`Invalid operation "${value}": use up, down, or keep-alive`);
}

export function formatUrlsOutput(links = []) {
  const map = {};
  for (const entry of links) {
    const port = Number(entry?.port);
    const url = safeUrl(entry?.url);
    if (!Number.isInteger(port) || port <= 0 || !url) continue;
    map[String(port)] = url;
  }
  return Object.keys(map).length > 0 ? JSON.stringify(map) : '';
}

function readRepo(context) {
  try {
    const repo = context?.repo;
    return { owner: repo?.owner ?? '', repo: repo?.repo ?? '' };
  } catch {
    return { owner: '', repo: '' };
  }
}

export async function resolveRef({ octokit, owner, repo, ref, log }) {
  if (FULL_SHA_RE.test(ref)) return ref;
  if (!owner || !repo) {
    throw new Error(`Could not resolve ref "${ref}": repository context is missing`);
  }
  if (typeof octokit?.rest?.repos?.getCommit !== 'function') {
    throw new Error(`Could not resolve ref "${ref}": GitHub API client is unavailable`);
  }
  log?.info('phase: resolve-ref');
  let data;
  try {
    ({ data } = await octokit.rest.repos.getCommit({ owner, repo, ref }));
  } catch (error) {
    throw new Error(`Could not resolve ref "${ref}": ${error?.message ?? error}`);
  }
  const sha = typeof data?.sha === 'string' ? data.sha.trim().toLowerCase() : '';
  if (!FULL_SHA_RE.test(sha)) {
    throw new Error(`Could not resolve ref "${ref}" to a valid commit SHA`);
  }
  return sha;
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
  client, key, projectSetup, idempotencyKey, timeoutMs, sequence, revision, alias, cpu, memory, persistent, public: isPublic, sleep, now, log, secrets = [],
}) {
  const parsedAlias = parseAlias(alias);
  const parsedCpu = parseCpu(cpu);
  const parsedMemoryGb = parseMemory(memory);
  const parsedPersistent = parsePersistent(persistent);
  const parsedPublic = parsePublic(isPublic);
  const deadline = now() + timeoutMs;
  const claimPath = `/v1/project-setups/${encodeURIComponent(projectSetup)}/prepared-preview/claim`;
  const claimBody = { name: key };
  if (sequence != null) claimBody.sequence = sequence;
  if (revision) claimBody.revision = revision;
  if (parsedAlias) claimBody.alias = parsedAlias;
  if (parsedCpu != null) claimBody.cpu = parsedCpu;
  if (parsedMemoryGb != null) claimBody.memory_mb = parsedMemoryGb * 1024;
  if (parsedPersistent !== null) claimBody.persistent = parsedPersistent;
  if (parsedPublic !== null) claimBody.public = parsedPublic;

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
  if (response.status === 409 && response.json?.error?.code === 'preview_alias_in_use') {
    throw apiError('Claiming preview', response);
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
      const customUrl = safeUrl(claim.custom_preview_url) || safeUrl(env?.custom_preview_url) || '';
      return { environmentId, url, customUrl, links, environment: env, deadline };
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
  const environmentId = env.id ?? env.environment_id ?? '';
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

// Runs the action. Returns { outcome, url, customUrl, urls, environmentId, error }; never throws.
export async function run({ inputs, context, octokit, fetch, sleep, now, log, setSecret = () => {} }) {
  const secrets = [inputs.apiKey, inputs.githubToken];
  const result = { outcome: 'failed', url: '', customUrl: '', urls: '', environmentId: '', error: '' };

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

  const pr = context?.payload?.pull_request;
  const { owner, repo } = readRepo(context);

  let customOperation = '';
  try {
    customOperation = parseOperation(inputs.operation);
  } catch (error) {
    result.error = redact(error?.message ?? error, secrets);
    return result;
  }

  if (customOperation === 'keep-alive') {
    const emptySummary = JSON.stringify({ renewed: [], skipped: [], failed: [] });
    let extraKeys = [];
    try {
      extraKeys = parseKeys(inputs.keys);
    } catch (error) {
      return {
        ...result,
        error: redact(error?.message ?? error, secrets),
        renewed: 0,
        skipped: 0,
        failed: 0,
        keepAliveSummary: emptySummary,
      };
    }
    if (!apiKey) {
      return {
        ...result,
        error: 'Input required and not supplied: api-key',
        renewed: 0,
        skipped: 0,
        failed: 0,
        keepAliveSummary: emptySummary,
      };
    }
    try {
      const client = createClient({ apiUrl: inputs.apiUrl, apiKey, fetch });
      const projectSetup = String(inputs.projectSetup ?? '').trim();
      return await runKeepAlive({
        client,
        projectSetup,
        extraKeys,
        context,
        octokit,
        owner,
        repo,
        timeoutMs: inputs.timeoutMs,
        sleep,
        now,
        log,
        secrets,
        previewKey,
      });
    } catch (error) {
      return {
        ...result,
        error: redact(error?.message ?? error, secrets),
        renewed: 0,
        skipped: 0,
        failed: 0,
        keepAliveSummary: emptySummary,
      };
    }
  }

  if (pr && pr.head?.repo?.full_name !== `${owner}/${repo}`) {
    log.notice('Skipping Driftverk preview for a pull request from a fork');
    result.outcome = 'skipped';
    return result;
  }

  let customKey = '';
  const customRef = String(inputs.ref ?? '').trim();
  try {
    customKey = parseKey(inputs.key);
  } catch (error) {
    result.error = redact(error?.message ?? error, secrets);
    return result;
  }

  if (!pr) {
    if (!customKey && !customOperation && !customRef) {
      result.error = 'This action only runs on pull_request events unless key, operation, and (for operation=up) ref inputs are provided';
      return result;
    }
    const missing = [];
    if (!customKey) missing.push('key');
    if (!customOperation) missing.push('operation');
    if (customOperation === 'up' && !customRef) missing.push('ref');
    if (missing.length > 0) {
      result.error = `Missing required ${missing.length === 1 ? 'input' : 'inputs'} without a pull_request event: ${missing.join(', ')}`;
      return result;
    }
  }

  if (!apiKey) {
    result.error = 'Input required and not supplied: api-key';
    return result;
  }

  const projectSetup = String(inputs.projectSetup ?? '').trim();
  if (!projectSetup) {
    result.error = 'Input required and not supplied: project-setup';
    return result;
  }

  let commentEnabled = Boolean(pr);
  let commentMarker = MARKER;
  let commentMarkerPrefix = '';
  let commentTemplate = '';
  let portLabels = new Map();
  let links = [];
  let headSha = '';
  let key = '';

  try {
    if (pr) {
      commentEnabled = parseBoolean(inputs.comment, true);
      commentMarker = normalizeMarker(inputs.commentMarker);
      commentMarkerPrefix = normalizeMarkerPrefix(inputs.commentMarkerPrefix);
      commentTemplate = inputs.commentTemplate ?? '';
      portLabels = parsePortLabels(inputs.portLabels);
    }

    key = customKey || previewKey(context.payload.repository?.id, pr.number);
    let alias = customOperation === 'up' ? parseAlias(inputs.alias) : '';
    let cpu = customOperation === 'up' ? parseCpu(inputs.cpu) : null;
    let memory = customOperation === 'up' ? parseMemory(inputs.memory) : null;
    let persistent = customOperation === 'up' ? parsePersistent(inputs.persistent) : null;
    let isPublic = customOperation === 'up' ? parsePublic(inputs.public) : null;
    const client = createClient({ apiUrl: inputs.apiUrl, apiKey, fetch });

    const needsPrRead = Boolean(pr) && (!customOperation || (customOperation === 'up' && !customRef));
    let current = null;
    if (needsPrRead) {
      if (typeof octokit?.rest?.pulls?.get !== 'function') {
        throw new Error('GitHub API client is unavailable to read the pull request');
      }
      ({ data: current } = await octokit.rest.pulls.get({ owner, repo, pull_number: pr.number }));
    }

    const operation = customOperation || (current?.state === 'closed' ? 'down' : 'up');
    if (operation === 'up') {
      if (!customOperation) {
        alias = parseAlias(inputs.alias);
        cpu = parseCpu(inputs.cpu);
        memory = parseMemory(inputs.memory);
        persistent = parsePersistent(inputs.persistent);
        isPublic = parsePublic(inputs.public);
      }
      headSha = customRef
        ? await resolveRef({ octokit, owner, repo, ref: customRef, log })
        : (current?.head?.sha ?? '');
    } else {
      headSha = current?.head?.sha ?? pr?.head?.sha ?? '';
    }

    const suffixTarget = customKey ? encodeURIComponent(key) : pr.number;
    const suffix = `${context.runId}-${context.runAttempt}-${suffixTarget}`;

    if (operation === 'down') {
      const { environmentId, deleted } = await cleanup({
        client, key, projectSetup, idempotencyKey: `preview-down-${suffix}`, log, secrets,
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
        projectSetup,
        idempotencyKey: `preview-claim-${suffix}`,
        timeoutMs: inputs.timeoutMs,
        sequence: hasCommand ? sequence : null,
        revision: (hasCommand || Boolean(customRef)) ? headSha : '',
        alias,
        cpu,
        memory,
        persistent,
        public: isPublic,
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

      Object.assign(result, {
        outcome: 'ready',
        environmentId: claimed.environmentId,
        url: claimed.url,
        customUrl: claimed.customUrl,
        urls: formatUrlsOutput(claimed.links),
      });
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

  if (commentEnabled && pr) {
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
