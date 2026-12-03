// In-environment update command execution, mirroring Driftverk CLI `preview up`.
import { redact } from './redact.js';
import { DriftverkError, apiError, getEnvironment } from './driftverk.js';
import { withNetworkRetry } from './network.js';

export const MAX_COMMAND_LENGTH = 8_000;
export const MAX_REPO_DIR_LENGTH = 1_000;
export const EXECUTION_POLL_INTERVAL_MS = 2_000;
export const MAX_OUTPUT_PAGES = 5;
export const OUTPUT_PAGE_SIZE = 100;
export const OUTPUT_TAIL_LINES = 10;
export const FULL_SHA_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export function shellLiteral(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

// Mirrors Driftverk CLI previewUpdateCommand(ref, command), with optional quoted exports
// placed after checkout/verify and before `sh -c`.
export function buildUpdateCommand(ref, command, envExports = []) {
  const verify = FULL_SHA_RE.test(ref)
    ? '{ test "$(git rev-parse HEAD)" = "$DRIFTVERK_REF" || { echo "checked out $(git rev-parse HEAD), expected $DRIFTVERK_REF" >&2; false; }; } && '
    : '';
  const exportsPart = envExports
    .map(([name, value]) => `export ${name}=${shellLiteral(value)} && `)
    .join('');
  return `export DRIFTVERK_REF=${shellLiteral(ref)}\ngit fetch --depth 1 origin "$DRIFTVERK_REF" && git checkout --detach FETCH_HEAD && ${verify}${exportsPart}sh -c ${shellLiteral(command)}`;
}

export function validateRepoDir(repoDir) {
  if (!repoDir) return '';
  if (!repoDir.startsWith('/') || repoDir.length > MAX_REPO_DIR_LENGTH || repoDir.includes('\0')) {
    throw new Error('repo-dir must be an absolute path starting with / (at most 1000 characters)');
  }
  return repoDir;
}

export function prepareUpdateCommand({ command, headSha, repoDir, envExports = [] }) {
  validateRepoDir(repoDir);
  if (!headSha || !FULL_SHA_RE.test(headSha)) {
    throw new Error('Pull request head SHA is missing or invalid');
  }
  if (command.includes('\0')) {
    throw new Error('command must not contain NUL characters');
  }
  for (const [, value] of envExports) {
    if (String(value).includes('\0')) {
      throw new Error('exported environment value must not contain NUL characters');
    }
  }
  const script = buildUpdateCommand(headSha, command, envExports);
  if (script.length > MAX_COMMAND_LENGTH) {
    throw new Error(`Update command exceeds the ${MAX_COMMAND_LENGTH} character limit (${script.length} characters)`);
  }
  return script;
}

// Reads up to MAX_OUTPUT_PAGES pages of execution output and returns the last ~10 lines, redacted.
// Never throws and never logs or returns raw unredacted output.
export async function fetchExecutionOutputTail({ client, executionId, log, secrets = [] }) {
  try {
    let raw = '';
    let after = '0';
    for (let page = 0; page < MAX_OUTPUT_PAGES; page++) {
      const path = `/v1/executions/${encodeURIComponent(executionId)}/output?after=${encodeURIComponent(after)}`;
      const response = await client.request('GET', path, { phase: 'execution-poll' });
      if (!response.ok) {
        log.warning(`Could not read command output: ${redact(apiError('Reading execution output', response).message, secrets)}`);
        break;
      }
      const chunks = Array.isArray(response.json?.data) ? response.json.data : [];
      if (chunks.length === 0) break;
      for (const chunk of chunks) {
        if (typeof chunk?.data !== 'string') continue;
        if (chunk.stream && chunk.stream !== 'stdout' && chunk.stream !== 'stderr') continue;
        raw += Buffer.from(chunk.data, 'base64').toString('utf8');
      }
      if (chunks.length < OUTPUT_PAGE_SIZE) break;
      const nextAfter = chunks[chunks.length - 1]?.sequence;
      if (nextAfter == null || String(nextAfter) === after) break;
      after = String(nextAfter);
    }
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines
      .slice(-OUTPUT_TAIL_LINES)
      .map(line => redact(line, secrets))
      .filter(Boolean);
  } catch (error) {
    log.warning(`Could not read command output: ${redact(error?.message ?? error, secrets)}`);
    return [];
  }
}

export async function runExecution({
  client, environmentId, environment, script, repoDir, sequence, idempotencyKey,
  deadline, sleep, now, log, secrets = [],
}) {
  const cwd = repoDir || environment?.workspace_path || '';
  if (!cwd || !cwd.startsWith('/') || cwd.length > MAX_REPO_DIR_LENGTH || cwd.includes('\0')) {
    throw new DriftverkError(
      repoDir
        ? 'repo-dir must be an absolute path starting with / (at most 1000 characters)'
        : 'Environment has no valid workspace_path; provide the repo-dir input',
      { environmentId },
    );
  }

  const execPath = `/v1/environments/${encodeURIComponent(environmentId)}/executions`;
  log.info('phase: execution-create');
  let response;
  for (;;) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw new DriftverkError('Preview command timed out before starting', { environmentId });
    }

    response = await withNetworkRetry({
      phase: 'execution-create',
      deadline,
      sleep,
      now,
      log,
      fn: () => {
        const currentRemainingMs = deadline - now();
        if (currentRemainingMs <= 0) {
          throw new DriftverkError('Preview command timed out before starting', { environmentId });
        }
        const timeoutSeconds = Math.max(1, Math.min(3_600, Math.ceil(currentRemainingMs / 1_000)));
        const body = { command: script, cwd, timeout_seconds: timeoutSeconds };
        if (sequence != null) body.preview_sequence = sequence;
        return client.request('POST', execPath, { body, idempotencyKey, phase: 'execution-create' });
      },
    });
    const code = response.json?.error?.code;
    if (response.status === 409 && code === 'preview_superseded') {
      throw new DriftverkError(
        response.json.error.message || 'A newer preview run has already claimed this preview',
        { status: 409, code: 'preview_superseded', environmentId },
      );
    }
    if (response.status === 409 && code === 'execution_active') {
      if (now() >= deadline) {
        throw new DriftverkError('Preview command timed out waiting for an active execution', { environmentId });
      }
      log.info('Another execution is active in this environment; retrying');
      await sleep(Math.min(EXECUTION_POLL_INTERVAL_MS, Math.max(0, deadline - now())));
      continue;
    }
    if (!response.ok) {
      const err = apiError('Starting preview command', response);
      err.environmentId = environmentId;
      throw err;
    }
    break;
  }

  const executionId = response.json?.data?.id;
  if (!executionId) {
    throw new DriftverkError('Execution response did not include id', { environmentId });
  }
  log.info(`Started preview command execution ${executionId}`);

  const pollPath = `/v1/executions/${encodeURIComponent(executionId)}`;
  log.info('phase: execution-poll');
  for (;;) {
    const poll = await withNetworkRetry({
      phase: 'execution-poll',
      deadline,
      sleep,
      now,
      log,
      fn: () => client.request('GET', pollPath, { phase: 'execution-poll' }),
    });
    if (!poll.ok) {
      const err = apiError('Reading execution', poll);
      err.environmentId = environmentId;
      throw err;
    }
    const exec = poll.json?.data ?? {};
    const status = exec.status;
    const exitCode = typeof exec.exit_code === 'number' ? exec.exit_code : null;

    if (status === 'succeeded') {
      if (exitCode === 0) return { executionId };
      const outputTail = await fetchExecutionOutputTail({ client, executionId, log, secrets });
      throw Object.assign(
        new DriftverkError(`Preview command exited with code ${exitCode ?? 'unknown'}`, { environmentId }),
        { outputTail },
      );
    }
    if (status === 'timed_out') {
      throw new DriftverkError('Preview command timed out', { environmentId });
    }
    if (status === 'cancelled') {
      if (sequence != null) {
        try {
          const currentEnv = await getEnvironment(client, environmentId);
          if (typeof currentEnv.preview_sequence === 'number' && currentEnv.preview_sequence > sequence) {
            throw new DriftverkError('Preview run was superseded by a newer run', {
              status: 409, code: 'preview_superseded', environmentId,
            });
          }
        } catch (checkError) {
          if (checkError instanceof DriftverkError && checkError.code === 'preview_superseded') throw checkError;
        }
      }
      throw new DriftverkError('Preview command was cancelled', { environmentId });
    }
    if (status === 'failed' || status === 'output_limit') {
      const outputTail = await fetchExecutionOutputTail({ client, executionId, log, secrets });
      const message = status === 'output_limit'
        ? 'Preview command exceeded output limit'
        : exitCode != null && exitCode !== 0
          ? `Preview command failed with exit code ${exitCode}`
          : 'Preview command failed';
      throw Object.assign(new DriftverkError(message, { environmentId }), { outputTail });
    }
    if (status === 'lost') {
      throw new DriftverkError('Preview command was lost', { environmentId });
    }
    if (status === 'queued' || status === 'running') {
      if (now() >= deadline) {
        throw new DriftverkError('Preview command timed out', { environmentId });
      }
      await sleep(EXECUTION_POLL_INTERVAL_MS);
      continue;
    }
    throw new DriftverkError(`Unknown preview command status: ${status ?? 'unknown'}`, { environmentId });
  }
}
