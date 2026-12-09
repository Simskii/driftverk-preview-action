// Lease renewal for open same-repo PR previews and optional extra preview keys.
import { randomUUID } from 'node:crypto';
import { apiError, keepAliveEnvironment, listEnvironments, matchPreviewEnvironment } from './driftverk.js';
import { withNetworkRetry } from './network.js';
import { redact } from './redact.js';

export function isSameRepoPullRequest(pr, owner, repo) {
  const headRepo = pr?.head?.repo;
  if (!headRepo) return false;
  const baseRepo = pr?.base?.repo;
  if (headRepo.id != null && baseRepo?.id != null) {
    return headRepo.id === baseRepo.id;
  }
  const headName = typeof headRepo.full_name === 'string' ? headRepo.full_name.toLowerCase() : '';
  const baseName = typeof baseRepo?.full_name === 'string'
    ? baseRepo.full_name.toLowerCase()
    : (owner && repo ? `${owner}/${repo}`.toLowerCase() : '');
  return Boolean(headName && baseName && headName === baseName);
}

async function resolveRepositoryId({ context, octokit, owner, repo, fallbackRepoId }) {
  const fromContext = context?.payload?.repository?.id ?? context?.repositoryId;
  if (fromContext !== undefined && fromContext !== null && String(fromContext).trim() !== '') {
    return fromContext;
  }
  if (typeof octokit?.rest?.repos?.get === 'function' && owner && repo) {
    const { data } = await octokit.rest.repos.get({ owner, repo });
    if (data?.id !== undefined && data?.id !== null) return data.id;
  }
  if (fallbackRepoId !== undefined && fallbackRepoId !== null && String(fallbackRepoId).trim() !== '') {
    return fallbackRepoId;
  }
  throw new Error('Could not determine repository ID for open pull request keys');
}

async function listOpenPullRequestKeys({ octokit, context, owner, repo, previewKey }) {
  if (!owner || !repo) {
    throw new Error('Cannot list open pull requests for keep-alive: repository context is missing');
  }
  if (typeof octokit?.paginate !== 'function' || typeof octokit?.rest?.pulls?.list !== 'function') {
    throw new Error('GitHub API client is unavailable to list open pull requests');
  }
  const openPulls = await octokit.paginate(octokit.rest.pulls.list, {
    owner,
    repo,
    state: 'open',
    per_page: 100,
  });
  const sameRepoPulls = (Array.isArray(openPulls) ? openPulls : []).filter(pr => isSameRepoPullRequest(pr, owner, repo));
  if (sameRepoPulls.length === 0) return [];
  const repositoryId = await resolveRepositoryId({
    context,
    octokit,
    owner,
    repo,
    fallbackRepoId: sameRepoPulls[0]?.base?.repo?.id,
  });
  return sameRepoPulls.map(pr => previewKey(repositoryId, pr.number));
}

export async function runKeepAlive({
  client, projectSetup, extraKeys = [], context, octokit, owner, repo, timeoutMs, sleep, now, log, secrets = [], previewKey,
}) {
  const prKeys = await listOpenPullRequestKeys({ octokit, context, owner, repo, previewKey });
  const targets = [];
  const seen = new Set();
  for (const key of [...prKeys, ...extraKeys]) {
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(key);
    }
  }

  const renewed = [];
  const skipped = [];
  const failed = [];

  if (targets.length === 0) {
    log.notice('No preview targets found for keep-alive');
    return {
      outcome: 'renewed',
      url: '',
      customUrl: '',
      urls: '',
      environmentId: '',
      error: '',
      renewed: 0,
      skipped: 0,
      failed: 0,
      keepAliveSummary: JSON.stringify({ renewed, skipped, failed }),
    };
  }

  const deadline = typeof timeoutMs === 'number' && timeoutMs > 0 ? now() + timeoutMs : undefined;
  log.info('phase: keep-alive');
  const environments = await withNetworkRetry({
    phase: 'keep-alive',
    deadline,
    sleep,
    now,
    log,
    fn: () => listEnvironments(client, { phase: 'keep-alive' }),
  });

  const runId = context?.runId ?? 0;
  const runAttempt = context?.runAttempt ?? 1;

  for (const key of targets) {
    let env;
    try {
      env = matchPreviewEnvironment(environments, { key, projectSetup });
    } catch (error) {
      const msg = redact(error?.message ?? error, secrets);
      failed.push(key);
      log.error(`keep-alive ${key}: failed (${msg})`);
      continue;
    }

    const environmentId = env?.id ?? env?.environment_id ?? '';
    if (!environmentId) {
      skipped.push(key);
      log.info(`keep-alive ${key}: skipped (no environment)`);
      continue;
    }

    const idempotencyKey = `preview-keep-alive-${runId}-${runAttempt}-${encodeURIComponent(key)}-${randomUUID()}`;
    let response;
    try {
      response = await withNetworkRetry({
        phase: 'keep-alive',
        deadline,
        sleep,
        now,
        log,
        fn: () => keepAliveEnvironment(client, environmentId, { idempotencyKey, phase: 'keep-alive' }),
      });
    } catch (error) {
      const msg = redact(error?.message ?? error, secrets);
      failed.push(key);
      log.error(`keep-alive ${key}: failed (${msg})`);
      continue;
    }

    if (response.ok) {
      const expiresAt = response.json?.data?.expires_at ?? '';
      renewed.push(key);
      log.info(expiresAt
        ? `keep-alive ${key}: renewed (expires ${expiresAt})`
        : `keep-alive ${key}: renewed`);
    } else if (response.status === 404 || response.status === 409) {
      const reason = response.json?.error?.code || response.json?.error?.message || `HTTP ${response.status}`;
      skipped.push(key);
      log.info(`keep-alive ${key}: skipped (${redact(reason, secrets)})`);
    } else {
      const err = apiError('Renewing preview lease', response);
      const msg = redact(err.message, secrets);
      failed.push(key);
      log.error(`keep-alive ${key}: failed (${msg})`);
    }
  }

  const keepAliveSummary = JSON.stringify({ renewed, skipped, failed });
  const error = failed.length > 0
    ? `Keep-alive failed for ${failed.length} preview${failed.length === 1 ? '' : 's'}: ${failed.join(', ')}`
    : '';
  return {
    outcome: failed.length > 0 ? 'failed' : 'renewed',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: '',
    error,
    renewed: renewed.length,
    skipped: skipped.length,
    failed: failed.length,
    keepAliveSummary,
  };
}
