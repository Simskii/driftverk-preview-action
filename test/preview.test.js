import test from 'node:test';
import assert from 'node:assert/strict';
import { run, previewKey, parseTimeoutMinutes } from '../src/preview.js';
import { MARKER, safeUrl } from '../src/comment.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const KEY = 'gh-42-pr-7';

function json(status, body) {
  return { status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : JSON.stringify(body)) };
}

// routes: array of [method, pathPrefixOrRegex, handler(call) => response]; consumed in order per match.
function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const call = { method: init.method, path: u.pathname + u.search, init, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const response = handler(call, calls);
    if (!response) throw new Error(`Unexpected request ${call.method} ${call.path}`);
    return response;
  };
  return { fetch, calls };
}

function mockOctokit({ state = 'open', comments = [] } = {}) {
  const writes = [];
  const octokit = {
    paginate: async () => comments,
    rest: {
      pulls: { get: async () => ({ data: { state } }) },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes };
}

function context({ fork = false } = {}) {
  return {
    repo: { owner: 'acme', repo: 'app' },
    runId: 1001,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    payload: {
      repository: { id: 42 },
      pull_request: { number: 7, head: { repo: { full_name: fork ? 'someone/app' : 'acme/app' } } },
    },
  };
}

function harness({ handler, prState, timeoutMs = 60_000 }) {
  const { fetch, calls } = mockFetch(handler);
  const { octokit, writes } = mockOctokit({ state: prState });
  let clock = 0;
  const logs = [];
  const log = { info: m => logs.push(m), notice: m => logs.push(m), warning: m => logs.push(m), error: m => logs.push(m) };
  return {
    calls, writes, logs,
    go: () => run({
      inputs: { apiKey: API_KEY, githubToken: GH_TOKEN, projectSetup: SETUP, apiUrl: 'https://api.acme.test', timeoutMs },
      context: context(), octokit, fetch, log,
      sleep: async ms => { clock += ms; },
      now: () => clock,
    }),
  };
}

const claimOk = json(200, { data: { environment_id: 'env-1', operation_id: 'op-1', source: 'spare', preview_url: 'https://p.acme.test/', preview_urls: { 3000: 'https://p.acme.test/' } } });

test('previewKey builds and validates the key', () => {
  assert.equal(previewKey(42, 7), KEY);
  assert.throws(() => previewKey(42, 0));
  assert.throws(() => previewKey(undefined, 7));
});

test('parseTimeoutMinutes accepts minutes', () => {
  assert.equal(parseTimeoutMinutes('12'), 12);
  assert.equal(parseTimeoutMinutes('5m'), 5);
  assert.throws(() => parseTimeoutMinutes('soon'));
  assert.throws(() => parseTimeoutMinutes('0'));
});

test('safeUrl only allows plain https URLs', () => {
  assert.equal(safeUrl('https://p.acme.test/'), 'https://p.acme.test/');
  assert.equal(safeUrl('http://p.acme.test/'), '');
  assert.equal(safeUrl('https://user:pw@p.acme.test/'), '');
  assert.equal(safeUrl('https://p.acme.test/<script>'), '');
});

test('claim then running environment succeeds', async () => {
  let polls = 0;
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return claimOk;
      if (call.method === 'GET') return json(200, { data: { id: 'env-1', state: ++polls < 3 ? 'provisioning' : 'running', active_operation: null } });
    },
  });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'ready', url: 'https://p.acme.test/', customUrl: '', urls: '{"3000":"https://p.acme.test/"}', environmentId: 'env-1', error: '' });
  const claim = h.calls[0];
  assert.equal(claim.path, `/v1/project-setups/${SETUP}/prepared-preview/claim`);
  assert.deepEqual(claim.body, { name: KEY });
  assert.equal(claim.init.headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(claim.init.headers['Idempotency-Key'], 'preview-claim-1001-1-7');
  assert.equal(claim.init.redirect, 'error');
  assert.match(h.writes[0].body, /^<!-- driftverk-preview -->\n\*\*Driftverk preview:\*\* ready/);
  assert.match(h.writes[0].body, /Preview: https:\/\/p\.acme\.test\//);
});

test('degraded environment after claim reports environment details', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return claimOk;
      return json(200, { data: {
        id: 'env-1', state: 'degraded', desired_state: 'running',
        error_message: 'Startup command exited with 1',
        blocked_reason: 'compute host offline',
        last_failed_operation: { operation: 'start', error_message: `boom ${API_KEY}` },
      } });
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.environmentId, 'env-1');
  assert.match(result.error, /Preview environment is degraded/);
  assert.match(result.error, /error_message: Startup command exited with 1/);
  assert.match(result.error, /blocked_reason: compute host offline/);
  assert.match(result.error, /last_failed_operation: start: boom \[redacted\]/);
  assert.ok(!result.error.includes(API_KEY));
  assert.ok(h.logs.includes('blocked_reason: compute host offline'));
  assert.match(h.writes[0].body, /failed: Preview environment is degraded/);
  assert.match(h.writes[0].body, /\[Workflow run\]\(https:\/\/github\.com\/acme\/app\/actions\/runs\/1001\)/);
});

test('failed state also fails', async () => {
  const h = harness({
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'failed', error_message: 'image pull failed' } }),
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /error_message: image pull failed/);
});

test('409 preview_failed surfaces the API message and environment details', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return json(409, { error: { code: 'preview_failed', message: 'The preview environment failed: host offline' } });
      if (call.path === '/v1/environments') return json(200, { data: [
        { id: 'env-other', preview_claim_key: KEY, preview_template_id: 'other-setup', state: 'running' },
        { id: 'env-9', preview_claim_key: KEY, preview_template_id: SETUP, state: 'degraded' },
      ] });
      if (call.path === '/v1/environments/env-9') return json(200, { data: { id: 'env-9', state: 'degraded', last_failed_operation: { operation: 'resume', error_message: 'host offline' } } });
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.environmentId, 'env-9');
  assert.match(result.error, /^The preview environment failed: host offline/);
  assert.match(result.error, /last_failed_operation: resume: host offline/);
});

test('409 preview_failed still fails when no environment is found', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return json(409, { error: { code: 'preview_failed', message: 'The preview environment failed: host offline' } });
      if (call.path === '/v1/environments') return json(200, { data: [] });
    },
  });
  const result = await h.go();
  assert.equal(result.error, 'The preview environment failed: host offline');
});

test('timeout while the environment stays provisioning', async () => {
  const h = harness({
    timeoutMs: 10_000,
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: {
      id: 'env-1', state: 'provisioning', blocked_reason: 'waiting for compute host',
    } }),
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /Preview wake timed out/);
  assert.match(result.error, /state: provisioning/);
  assert.match(result.error, /blocked_reason: waiting for compute host/);
  assert.equal(result.environmentId, 'env-1');
});

test('non-public preview_port URL from GET environment is not posted as public URL', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return json(200, { data: { environment_id: 'env-1', source: 'pool', preview_url: null, preview_urls: {} } });
      return json(200, { data: {
        id: 'env-1', state: 'running', preview_port: 3000, public_ports: [],
        preview_urls: [{ port: 3000, url: 'https://3000-priv.acme.test/' }],
      } });
    },
  });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'ready', url: '', customUrl: '', urls: '', environmentId: 'env-1', error: '' });
  assert.match(h.writes[0].body, /no public preview URL/);
  assert.ok(!h.writes[0].body.includes('3000-priv.acme.test'));
});

test('fallback public URL from GET environment prefers listed preview_port', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return json(200, { data: { environment_id: 'env-1', source: 'pool', preview_url: null, preview_urls: {} } });
      return json(200, { data: {
        id: 'env-1', state: 'running', preview_port: 8080, public_ports: [4000, 8080],
        preview_urls: [
          { port: 4000, url: 'https://4000-pub.acme.test/' },
          { port: 8080, url: 'https://8080-pub.acme.test/' },
        ],
      } });
    },
  });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'ready', url: 'https://8080-pub.acme.test/', customUrl: '', urls: '{"4000":"https://4000-pub.acme.test/","8080":"https://8080-pub.acme.test/"}', environmentId: 'env-1', error: '' });
});

test('409 preview_failed lookup warning is redacted', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') return json(409, { error: { code: 'preview_failed', message: 'The preview environment failed: host offline' } });
      if (call.path === '/v1/environments') return json(500, { error: { code: 'internal', message: `leak ${API_KEY} https://secret.acme.test` } });
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.ok(h.logs.some(line => line.includes('[redacted]') && line.includes('[redacted URL]')));
  assert.ok(h.logs.every(line => !line.includes(API_KEY) && !line.includes('secret.acme.test')));
});

test('preview_cleanup_pending is retried then succeeds', async () => {
  let claims = 0;
  const h = harness({
    handler: call => {
      if (call.method === 'POST') {
        return ++claims < 3 ? json(409, { error: { code: 'preview_cleanup_pending', message: 'Retry shortly' } }) : claimOk;
      }
      return json(200, { data: { id: 'env-1', state: 'running' } });
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(claims, 3);
});

test('other API errors include status, code and message, redacted', async () => {
  const h = harness({
    handler: () => json(403, { error: { code: 'forbidden', message: `Key ${API_KEY} lacks write scope, see https://docs.acme.test` } }),
  });
  const result = await h.go();
  assert.equal(result.error, 'Claiming preview failed with HTTP 403: forbidden: Key [redacted] lacks write scope, see [redacted URL]');
});

test('closed PR with no environment succeeds without deleting', async () => {
  const h = harness({
    prState: 'closed',
    handler: call => call.method === 'GET' && call.path === '/v1/environments'
      ? json(200, { data: [{ id: 'env-old', preview_claim_key: KEY, preview_template_id: SETUP, state: 'deleted' }] })
      : undefined,
  });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'absent', url: '', customUrl: '', urls: '', environmentId: '', error: '' });
  assert.equal(h.calls.length, 1);
  assert.match(h.writes[0].body, /no preview to delete/);
});

test('closed PR deletes the environment, following pagination', async () => {
  const h = harness({
    prState: 'closed',
    handler: call => {
      if (call.path === '/v1/environments') return json(200, { data: [], next_cursor: 'c2' });
      if (call.path === '/v1/environments?cursor=c2') return json(200, { data: [{ id: 'env-5', preview_claim_key: KEY, preview_template_id: SETUP, state: 'running' }] });
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-5') return json(202, { data: {} });
    },
  });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'deleted', url: '', customUrl: '', urls: '', environmentId: 'env-5', error: '' });
  assert.equal(h.calls[2].init.headers['Idempotency-Key'], 'preview-down-1001-1-7');
  assert.match(h.writes[0].body, /deleted \(PR closed\)/);
});

test('fork pull requests are skipped without calling Driftverk', async () => {
  const { fetch, calls } = mockFetch(() => undefined);
  const { octokit, writes } = mockOctokit();
  const result = await run({
    inputs: { apiKey: API_KEY, githubToken: GH_TOKEN, projectSetup: SETUP, apiUrl: 'https://api.acme.test', timeoutMs: 1000 },
    context: context({ fork: true }), octokit, fetch,
    log: { info() {}, notice() {}, warning() {}, error() {} }, sleep: async () => {}, now: () => 0,
  });
  assert.equal(result.outcome, 'skipped');
  assert.equal(calls.length, 0);
  assert.equal(writes.length, 0);
});

test('outside a pull request the action fails clearly', async () => {
  const result = await run({ inputs: {}, context: { payload: {} }, log: {} });
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /only runs on pull_request events/);
});

test('an existing sticky comment is updated', async () => {
  const { fetch } = mockFetch(call => call.method === 'POST' ? claimOk : json(200, { data: { state: 'running' } }));
  const { octokit, writes } = mockOctokit({ comments: [{ id: 5, body: 'other' }, { id: 9, body: `${MARKER}\nold` }] });
  await run({
    inputs: { apiKey: API_KEY, githubToken: GH_TOKEN, projectSetup: SETUP, apiUrl: 'https://api.acme.test', timeoutMs: 1000 },
    context: context(), octokit, fetch,
    log: { info() {}, notice() {}, warning() {}, error() {} }, sleep: async () => {}, now: () => 0,
  });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].type, 'update');
  assert.equal(writes[0].comment_id, 9);
});
