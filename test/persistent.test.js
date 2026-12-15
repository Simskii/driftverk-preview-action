import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parsePersistent, parsePublic } from '../src/preview.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const BRANCH_KEY = 'gh-42-pr-900001';
const SHA_1 = '0123456789abcdef0123456789abcdef01234567';

function json(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = {
      url,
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

function mockOctokit({ state = 'open', prSha = SHA_1, openPulls = [], comments = [] } = {}) {
  const writes = [];
  const pullsCalls = [];
  const commitCalls = [];
  const octokit = {
    paginate: async fn => (fn === octokit.rest.pulls.list ? openPulls : comments),
    rest: {
      pulls: {
        list: async () => ({ data: openPulls }),
        get: async args => {
          pullsCalls.push(args);
          return { data: { state, head: { sha: prSha } } };
        },
      },
      repos: {
        getCommit: async args => {
          commitCalls.push(args);
          return { data: { sha: SHA_1 } };
        },
      },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes, pullsCalls, commitCalls };
}

function prContext() {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 6001,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    payload: {
      repository: { id: 42 },
      pull_request: { number: 7, head: { sha: SHA_1, repo: { full_name: 'acme/web' } } },
    },
  };
}

function nonPrContext() {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 6002,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    payload: { repository: { id: 42 } },
  };
}

function harness({
  handler,
  context = prContext(),
  prState = 'open',
  openPulls = [],
  inputOverrides = {},
  timeoutMs = 60_000,
} = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes, pullsCalls, commitCalls } = mockOctokit({ state: prState, openPulls });
  let clock = 0;
  const logs = [];
  const log = {
    info: m => logs.push(m),
    notice: m => logs.push(m),
    warning: m => logs.push(m),
    error: m => logs.push(m),
  };
  return {
    calls,
    writes,
    pullsCalls,
    commitCalls,
    logs,
    go: () => run({
      inputs: {
        apiKey: API_KEY,
        githubToken: GH_TOKEN,
        projectSetup: SETUP,
        apiUrl: 'https://api.example.com',
        timeoutMs,
        comment: true,
        ...inputOverrides,
      },
      context,
      octokit,
      fetch,
      log,
      sleep: async ms => { clock += ms; },
      now: () => clock,
    }),
  };
}

function claimSuccessHandler() {
  return call => {
    if (call.method === 'POST' && call.path.endsWith('/claim')) {
      return json(200, {
        data: {
          environment_id: 'env-persist-1',
          source: 'spare',
          preview_url: 'https://8080-preview.example.com/',
          preview_urls: { 8080: 'https://8080-preview.example.com/' },
        },
      });
    }
    if (call.method === 'GET' && call.path === '/v1/environments/env-persist-1') {
      return json(200, { data: { id: 'env-persist-1', state: 'running', active_operation: null } });
    }
  };
}

test('parsePersistent accepts true/false, returns null when empty, and rejects invalid values', () => {
  assert.equal(parsePersistent(undefined), null);
  assert.equal(parsePersistent(null), null);
  assert.equal(parsePersistent(''), null);
  assert.equal(parsePersistent('   \t\n  '), null);

  for (const val of [true, 'true', 'TRUE', 'True', '  true  ']) {
    assert.equal(parsePersistent(val), true);
  }

  for (const val of [false, 'false', 'FALSE', 'False', '  false  ']) {
    assert.equal(parsePersistent(val), false);
  }

  for (const invalid of ['yes', 'no', '1', '0', 'on', 'off', 'invalid', 1, 0, NaN]) {
    assert.throws(() => parsePersistent(invalid), /Invalid persistent/, `expected "${invalid}" to be rejected`);
  }
});

test('persistent=true sends persistent: true in claim body for PR and branch up operations', async () => {
  // Open PR (implicit up).
  const hPr = harness({
    inputOverrides: { persistent: 'true' },
    handler: claimSuccessHandler(),
  });
  const resPr = await hPr.go();
  assert.equal(resPr.outcome, 'ready');
  assert.equal(resPr.environmentId, 'env-persist-1');
  assert.deepEqual(hPr.calls[0].body, {
    name: 'gh-42-pr-7',
    persistent: true,
  });

  // Non-PR branch preview (explicit up) combined with alias, cpu, memory.
  const hBranch = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      ref: SHA_1,
      operation: 'up',
      alias: 'acme-staging',
      cpu: '2',
      memory: '4',
      persistent: ' TRUE ',
    },
    handler: claimSuccessHandler(),
  });
  const resBranch = await hBranch.go();
  assert.equal(resBranch.outcome, 'ready');
  assert.deepEqual(hBranch.calls[0].body, {
    name: BRANCH_KEY,
    revision: SHA_1,
    alias: 'acme-staging',
    cpu: 2,
    memory_mb: 4096,
    persistent: true,
  });
});

test('persistent=false explicitly sends persistent: false in claim body', async () => {
  for (const value of ['false', ' FALSE ', false]) {
    const h = harness({
      inputOverrides: { persistent: value },
      handler: claimSuccessHandler(),
    });
    const res = await h.go();
    assert.equal(res.outcome, 'ready');
    assert.deepEqual(h.calls[0].body, {
      name: 'gh-42-pr-7',
      persistent: false,
    });
    assert.equal(Object.hasOwn(h.calls[0].body, 'persistent'), true);
    assert.strictEqual(h.calls[0].body.persistent, false);
  }
});

test('omitted or empty persistent does not send persistent field in claim body', async () => {
  for (const value of [undefined, null, '', '   ', '\t']) {
    const h = harness({
      inputOverrides: { persistent: value },
      handler: claimSuccessHandler(),
    });
    const res = await h.go();
    assert.equal(res.outcome, 'ready');
    assert.deepEqual(h.calls[0].body, { name: 'gh-42-pr-7' });
    assert.equal('persistent' in h.calls[0].body, false);
  }
});

test('invalid persistent value is rejected locally before any API calls', async () => {
  // Explicit operation=up without PR: zero GitHub or Driftverk calls.
  const hBranch = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'staging',
      operation: 'up',
      persistent: 'yes',
    },
  });
  const resBranch = await hBranch.go();
  assert.equal(resBranch.outcome, 'failed');
  assert.match(resBranch.error, /Invalid persistent "yes"/);
  assert.equal(hBranch.calls.length, 0);
  assert.equal(hBranch.commitCalls.length, 0);
  assert.equal(hBranch.pullsCalls.length, 0);

  // Explicit operation=up on PR: fails before pulls.get and Driftverk fetch.
  const hPrExplicit = harness({
    context: prContext(),
    inputOverrides: {
      operation: 'up',
      persistent: '1',
    },
  });
  const resPrExplicit = await hPrExplicit.go();
  assert.equal(resPrExplicit.outcome, 'failed');
  assert.match(resPrExplicit.error, /Invalid persistent "1"/);
  assert.equal(hPrExplicit.pullsCalls.length, 0);
  assert.equal(hPrExplicit.calls.length, 0);

  // Implicit operation on open PR: fails before ref resolution and Driftverk claim, and posts comment.
  const hPrImplicit = harness({
    context: prContext(),
    prState: 'open',
    inputOverrides: {
      ref: 'feature-branch',
      persistent: 'nope',
    },
  });
  const resPrImplicit = await hPrImplicit.go();
  assert.equal(resPrImplicit.outcome, 'failed');
  assert.match(resPrImplicit.error, /Invalid persistent "nope"/);
  assert.equal(hPrImplicit.commitCalls.length, 0);
  assert.equal(hPrImplicit.calls.length, 0);
  assert.equal(hPrImplicit.writes.length, 1);
  assert.match(hPrImplicit.writes[0].body, /failed: Invalid persistent "nope"/);
});

test('public accepts booleans and trimmed true/false strings and rejects other values', () => {
  for (const value of [true, 'true', ' TRUE ']) assert.equal(parsePublic(value), true);
  for (const value of [false, 'false', ' False ']) assert.equal(parsePublic(value), false);
  for (const value of ['yes', 'no', '1', '0', 'on', 'off', 1, 0, NaN]) {
    assert.throws(() => parsePublic(value), /Invalid public .*use true or false/);
  }
});

test('public=false claims a private PR preview with empty URL outputs', async () => {
  const running = claimSuccessHandler();
  const h = harness({
    inputOverrides: { public: 'false', persistent: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(200, { data: { environment_id: 'env-persist-1', source: 'spare' } });
      }
      return running(call);
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(h.calls[0].body, { name: 'gh-42-pr-7', persistent: true, public: false });
  assert.equal(result.url, '');
  assert.equal(result.customUrl, '');
});

test('public=true enables public URLs on a branch claim', async () => {
  const h = harness({
    context: nonPrContext(),
    inputOverrides: { key: BRANCH_KEY, ref: SHA_1, operation: 'up', public: ' TRUE ' },
    handler: claimSuccessHandler(),
  });
  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(h.calls[0].body, { name: BRANCH_KEY, revision: SHA_1, public: true });
  assert.equal(result.url, 'https://8080-preview.example.com/');
});

test('omitted or empty public leaves the claim field unset', async () => {
  for (const value of [undefined, null, '', '   ', '\t']) {
    const h = harness({ inputOverrides: { public: value }, handler: claimSuccessHandler() });
    assert.equal((await h.go()).outcome, 'ready');
    assert.deepEqual(h.calls[0].body, { name: 'gh-42-pr-7' });
  }
});

test('invalid public fails before ref resolution or claim on explicit and implicit up', async () => {
  for (const operation of ['up', '']) {
    const h = harness({ inputOverrides: { operation, public: 'yes', ref: 'staging' } });
    const result = await h.go();
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /Invalid public "yes": use true or false/);
    assert.equal(h.pullsCalls.length, operation ? 0 : 1);
    assert.equal(h.commitCalls.length, 0);
    assert.equal(h.calls.length, 0);
  }
});

test('persistent and public are ignored for operation down (explicit and closed PR) and keep-alive', async () => {
  // 1) Explicit operation=down without PR ignores persistent (including invalid values).
  const hDown = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      operation: 'down',
      persistent: 'invalid',
      public: 'invalid',
    },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [{ id: 'env-del-1', preview_claim_key: BRANCH_KEY, preview_template_id: SETUP, state: 'running' }],
        });
      }
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-del-1') {
        return json(202, { data: {} });
      }
    },
  });
  const resDown = await hDown.go();
  assert.equal(resDown.outcome, 'deleted');
  assert.equal(resDown.environmentId, 'env-del-1');
  assert.equal(resDown.error, '');

  // 2) Closed PR (implicit down) ignores persistent.
  const hClosedPr = harness({
    context: prContext(),
    prState: 'closed',
    inputOverrides: { persistent: 'true', public: 'invalid' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [] });
      }
    },
  });
  const resClosedPr = await hClosedPr.go();
  assert.equal(resClosedPr.outcome, 'absent');
  assert.equal(resClosedPr.error, '');

  // 3) operation=keep-alive ignores persistent.
  const hKeepAlive = harness({
    context: nonPrContext(),
    openPulls: [
      { number: 7, state: 'open', head: { repo: { id: 42, full_name: 'acme/web' } }, base: { repo: { id: 42, full_name: 'acme/web' } } },
    ],
    inputOverrides: {
      operation: 'keep-alive',
      persistent: 'invalid',
      public: 'invalid',
    },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [{ id: 'env-ka-1', preview_claim_key: 'gh-42-pr-7', preview_template_id: SETUP, state: 'running' }],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-ka-1/keep-alive') {
        return json(200, { data: { expires_at: '2026-12-09T00:00:00Z' } });
      }
    },
  });
  const resKeepAlive = await hKeepAlive.go();
  assert.equal(resKeepAlive.outcome, 'renewed');
  assert.equal(resKeepAlive.renewed, 1);
  assert.equal(resKeepAlive.error, '');
});
