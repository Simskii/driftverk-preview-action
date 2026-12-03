import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/preview.js';
import { DriftverkError } from '../src/driftverk.js';
import { describeFetchError, isRetriableNetworkError, urlHostPath } from '../src/network.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

function json(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function networkErr(code, causeMessage = 'socket closed') {
  const cause = Object.assign(new Error(causeMessage), code ? { code } : {});
  return new TypeError('fetch failed', { cause });
}

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = {
      url,
      origin: u.origin,
      method: init.method ?? 'GET',
      path: u.pathname + u.search,
      init,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const response = handler(call, calls);
    if (!response) throw new Error(`Unexpected request ${call.method} ${url}`);
    return response;
  };
  return { fetch, calls };
}

function mockOctokit({ state = 'open', sha = HEAD_SHA } = {}) {
  const writes = [];
  const octokit = {
    paginate: async () => [],
    rest: {
      pulls: { get: async () => ({ data: { state, head: { sha } } }) },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes };
}

function harness({ handler, prState = 'open', timeoutMs = 120_000, inputOverrides = {} } = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes } = mockOctokit({ state: prState });
  let clock = 0;
  const sleeps = [];
  const logs = [];
  const log = { info: m => logs.push(m), notice: m => logs.push(m), warning: m => logs.push(m), error: m => logs.push(m) };
  return {
    calls, writes, logs, sleeps,
    go: () => run({
      inputs: {
        apiKey: API_KEY,
        githubToken: GH_TOKEN,
        projectSetup: SETUP,
        apiUrl: 'https://api.acme.test',
        timeoutMs,
        ...inputOverrides,
      },
      context: {
        repo: { owner: 'acme', repo: 'app' },
        runId: 1001,
        runAttempt: 1,
        serverUrl: 'https://github.com',
        apiUrl: 'https://api.github.test',
        payload: {
          repository: { id: 42 },
          pull_request: { number: 7, head: { repo: { full_name: 'acme/app' } } },
        },
      },
      octokit,
      fetch,
      log,
      setSecret: () => {},
      sleep: async ms => { sleeps.push(ms); clock += ms; },
      now: () => clock,
    }),
  };
}

const claimOk = json(200, {
  data: {
    environment_id: 'env-1',
    source: 'existing',
    preview_url: 'https://8080-p.acme.test/',
    preview_urls: { 8080: 'https://8080-p.acme.test/' },
  },
});

test('describeFetchError includes phase, cause code/message, host+path without query, HTTP status, and redacts secrets', () => {
  assert.equal(urlHostPath('https://user:pw@api.acme.test/v1/environments/env-1?sig=TOPSECRET'), 'api.acme.test/v1/environments/env-1');

  const err = networkErr('ECONNRESET', `read failed for ${API_KEY} https://signed.acme.test/zip?sig=secret`);
  const formatted = describeFetchError(err, {
    phase: 'wait-poll',
    url: 'https://api.acme.test/v1/environments/env-1?token=SHOULD_NOT_APPEAR',
    status: 502,
    secrets: [API_KEY],
  });
  assert.match(formatted, /^wait-poll \(api\.acme\.test\/v1\/environments\/env-1\) HTTP 502:/);
  assert.match(formatted, /TypeError: fetch failed/);
  assert.match(formatted, /cause: ECONNRESET:/);
  assert.ok(!formatted.includes('SHOULD_NOT_APPEAR'));
  assert.ok(!formatted.includes(API_KEY));
  assert.ok(!formatted.includes('signed.acme.test'));
  assert.ok(formatted.includes('[redacted]'));
  assert.ok(formatted.includes('[redacted URL]'));

  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const formattedTimeout = describeFetchError(timeoutErr, {
    phase: 'artifact-lookup',
    url: 'https://api.github.test/repos/acme/app/actions/artifacts/555/zip',
  });
  assert.match(formattedTimeout, /^artifact-lookup \(api\.github\.test\/repos\/acme\/app\/actions\/artifacts\/555\/zip\): TimeoutError:/);

  assert.equal(isRetriableNetworkError(networkErr('ECONNRESET')), true);
  assert.equal(isRetriableNetworkError(networkErr('UND_ERR_SOCKET')), true);
  assert.equal(isRetriableNetworkError(networkErr('UND_ERR_CONNECT_TIMEOUT')), true);
  assert.equal(isRetriableNetworkError(networkErr('ETIMEDOUT')), true);
  assert.equal(isRetriableNetworkError(new TypeError('fetch failed')), true);
  assert.equal(isRetriableNetworkError(new DriftverkError('Not found', { status: 404, code: 'not_found' })), false);
  assert.equal(isRetriableNetworkError(timeoutErr), false);
  assert.equal(isRetriableNetworkError(networkErr('UND_ERR_ABORTED')), false);
});

test('wait-poll retries transient network errors (ECONNRESET, UND_ERR_SOCKET), logs phases and progress, and does not retry 4xx', async () => {
  let envCalls = 0;
  const h = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        envCalls++;
        if (envCalls === 1) throw networkErr('ECONNRESET', 'read ECONNRESET');
        if (envCalls === 2) throw networkErr('UND_ERR_SOCKET', 'other side closed');
        if (envCalls < 18) return json(200, { data: { id: 'env-1', state: 'provisioning', active_operation: 'start' } });
        return json(200, { data: { id: 'env-1', state: 'running', active_operation: null } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(h.sleeps[0], 1_000);
  assert.equal(h.sleeps[1], 2_000);
  assert.ok(h.logs.includes('phase: claim'));
  assert.ok(h.logs.includes('phase: wait-poll'));
  assert.ok(h.logs.includes('retrying wait-poll after ECONNRESET (attempt 1)'));
  assert.ok(h.logs.includes('retrying wait-poll after UND_ERR_SOCKET (attempt 2)'));
  assert.ok(h.logs.some(line => line.includes('phase: wait-poll (state=provisioning, active_operation=start)')));
  assert.ok(h.logs.includes('phase: wait-poll done, state=running'));

  // 4xx DriftverkError during wait-poll must NOT be retried.
  let get404Calls = 0;
  const h404 = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        get404Calls++;
        return json(404, { error: { code: 'not_found', message: 'gone' } });
      }
    },
  });
  const res404 = await h404.go();
  assert.equal(res404.outcome, 'failed');
  assert.match(res404.error, /Reading environment failed with HTTP 404/);
  // 1 wait-poll call + 1 best-effort details lookup = 2 total, no network retries.
  assert.equal(get404Calls, 2);
  assert.ok(h404.logs.every(line => !line.startsWith('retrying wait-poll')));
});

test('wait-poll exhausting network retries reports phase, host+path, cause, and fallback env details', async () => {
  let envCalls = 0;
  const h = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        envCalls++;
        if (envCalls === 1) return json(200, { data: { id: 'env-1', state: 'provisioning', blocked_reason: 'warming image' } });
        throw networkErr('ECONNRESET', 'read ECONNRESET');
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.environmentId, 'env-1');
  assert.match(result.error, /wait-poll \(api\.acme\.test\/v1\/environments\/env-1\): TypeError: fetch failed \(cause: ECONNRESET: read ECONNRESET\)/);
  assert.match(result.error, /blocked_reason: warming image/);
  assert.ok(h.logs.includes('retrying wait-poll after ECONNRESET (attempt 3)'));
});

test('claim, execution POST, and execution poll retry network errors and preserve Idempotency-Key', async () => {
  let claimAttempts = 0;
  let execPostAttempts = 0;
  let execPollAttempts = 0;

  const h = harness({
    inputOverrides: { command: './deploy.sh' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        claimAttempts++;
        if (claimAttempts === 1) throw networkErr('EAI_AGAIN', 'temporary dns failure');
        return claimOk;
      }
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        execPostAttempts++;
        if (execPostAttempts < 3) throw networkErr('ECONNRESET', 'connection reset');
        return json(201, { data: { id: 'exec-7', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-7') {
        execPollAttempts++;
        if (execPollAttempts === 1) throw networkErr('UND_ERR_SOCKET', 'closed');
        return json(200, { data: { id: 'exec-7', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(claimAttempts, 2);
  assert.equal(execPostAttempts, 3);
  assert.equal(execPollAttempts, 2);

  const claimCalls = h.calls.filter(c => c.path.endsWith('/claim'));
  assert.equal(claimCalls[0].init.headers['Idempotency-Key'], 'preview-claim-1001-1-7');
  assert.equal(claimCalls[1].init.headers['Idempotency-Key'], 'preview-claim-1001-1-7');

  const execCalls = h.calls.filter(c => c.path === '/v1/environments/env-1/executions');
  assert.equal(execCalls.length, 3);
  for (const call of execCalls) {
    assert.equal(call.init.headers['Idempotency-Key'], 'preview-exec-1001-1-7');
  }
  assert.ok(h.logs.includes('retrying claim after EAI_AGAIN (attempt 1)'));
  assert.ok(h.logs.includes('phase: execution-create'));
  assert.ok(h.logs.includes('retrying execution-create after ECONNRESET (attempt 1)'));
  assert.ok(h.logs.includes('retrying execution-create after ECONNRESET (attempt 2)'));
  assert.ok(h.logs.includes('phase: execution-poll'));
  assert.ok(h.logs.includes('retrying execution-poll after UND_ERR_SOCKET (attempt 1)'));
});

test('artifact lookup handles opaqueredirect/status 0 without following redirect and reports fetch failed with phase artifact-lookup', async () => {
  // 1) opaqueredirect / status 0 fails clearly with response type and does not follow redirect.
  const hOpaque = harness({
    inputOverrides: { command: './deploy.sh', artifactId: '555' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/555/zip') {
        return { status: 0, ok: false, type: 'opaqueredirect', headers: new Headers(), text: async () => '' };
      }
    },
  });
  const resOpaque = await hOpaque.go();
  assert.equal(resOpaque.outcome, 'failed');
  assert.equal(resOpaque.environmentId, 'env-1');
  assert.match(resOpaque.error, /artifact-lookup \(api\.github\.test\/repos\/acme\/app\/actions\/artifacts\/555\/zip\)/);
  assert.match(resOpaque.error, /Location header is unreadable/);
  assert.match(resOpaque.error, /opaqueredirect/);
  assert.equal(hOpaque.calls.filter(c => c.origin === 'https://api.github.test').length, 1);
  assert.ok(hOpaque.logs.includes('phase: artifact-lookup'));

  // 2) Thrown fetch failed during artifact lookup reports phase artifact-lookup, host+path, cause, and env details.
  const hThrown = harness({
    inputOverrides: { command: './deploy.sh', artifactId: '555' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app', blocked_reason: 'ok-after-claim' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/555/zip') {
        throw networkErr('UND_ERR_CONNECT_TIMEOUT', 'connect timeout');
      }
    },
  });
  const resThrown = await hThrown.go();
  assert.equal(resThrown.outcome, 'failed');
  assert.equal(resThrown.environmentId, 'env-1');
  assert.match(resThrown.error, /artifact-lookup \(api\.github\.test\/repos\/acme\/app\/actions\/artifacts\/555\/zip\): TypeError: fetch failed \(cause: UND_ERR_CONNECT_TIMEOUT: connect timeout\)/);
  assert.match(resThrown.error, /blocked_reason: ok-after-claim/);
});

test('cleanup logs phase: cleanup', async () => {
  const h = harness({
    prState: 'closed',
    handler: call => call.path === '/v1/environments' ? json(200, { data: [] }) : undefined,
  });
  const res = await h.go();
  assert.equal(res.outcome, 'absent');
  assert.ok(h.logs.includes('phase: cleanup'));
});
