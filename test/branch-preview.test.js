import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parseKey, parseOperation, formatUrlsOutput } from '../src/preview.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const BRANCH_KEY = 'gh-42-pr-900001';
const SHA_1 = '0123456789abcdef0123456789abcdef01234567';
const SHA_2 = 'fedcba9876543210fedcba9876543210fedcba98';
const SHA_256 = 'a'.repeat(64);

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

function mockOctokit({ state = 'open', prSha = SHA_1, commitMap = {}, commitError = null, comments = [] } = {}) {
  const writes = [];
  const pullsCalls = [];
  const commitCalls = [];
  const octokit = {
    paginate: async () => comments,
    rest: {
      pulls: {
        get: async args => {
          pullsCalls.push(args);
          return { data: { state, head: { sha: prSha } } };
        },
      },
      repos: {
        getCommit: async args => {
          commitCalls.push(args);
          if (commitError) throw commitError;
          if (!(args.ref in commitMap)) {
            throw Object.assign(new Error(`No commit found for SHA: ${args.ref}`), { status: 422 });
          }
          return { data: { sha: commitMap[args.ref] } };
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

function nonPrContext() {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 2002,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    apiUrl: 'https://api.github.test',
    payload: { repository: { id: 42 } },
  };
}

function prContext({ prNumber = 7 } = {}) {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 2002,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    apiUrl: 'https://api.github.test',
    payload: {
      repository: { id: 42 },
      pull_request: { number: prNumber, head: { sha: SHA_1, repo: { full_name: 'acme/web' } } },
    },
  };
}

function harness({
  handler,
  context = nonPrContext(),
  prState = 'open',
  prSha = SHA_1,
  commitMap = {},
  commitError = null,
  inputOverrides = {},
  timeoutMs = 60_000,
} = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes, pullsCalls, commitCalls } = mockOctokit({ state: prState, prSha, commitMap, commitError });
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
        apiUrl: 'https://api.acme.test',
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

const claimMultiPort = json(200, {
  data: {
    environment_id: 'env-branch-1',
    source: 'spare',
    preview_url: 'https://8080-branch.acme.test/',
    preview_urls: {
      8080: 'https://8080-branch.acme.test/',
      4000: 'https://4000-branch.acme.test/',
    },
  },
});

test('custom key, full SHA ref, and operation=up work without a pull_request event and skip pulls.get and commenting', async () => {
  const h = harness({
    inputOverrides: {
      key: BRANCH_KEY,
      ref: SHA_2,
      operation: 'up',
      command: './scripts/preview-update.sh',
      comment: true,
    },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, {
          data: {
            id: 'env-branch-1',
            state: 'running',
            active_operation: null,
            workspace_path: '/workspace/web',
            public_ports: [4000, 8080],
            preview_urls: [
              { port: 8080, url: 'https://8080-branch.acme.test/' },
              { port: 4000, url: 'https://4000-branch.acme.test/' },
              { port: 5432, url: 'https://5432-private.acme.test/' },
            ],
          },
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-branch-1/executions') {
        return json(201, { data: { id: 'exec-1', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-1') {
        return json(200, { data: { id: 'exec-1', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'ready',
    url: 'https://8080-branch.acme.test/',
    customUrl: '',
    urls: JSON.stringify({
      4000: 'https://4000-branch.acme.test/',
      8080: 'https://8080-branch.acme.test/',
    }),
    environmentId: 'env-branch-1',
    error: '',
  });
  assert.equal(h.pullsCalls.length, 0);
  assert.equal(h.commitCalls.length, 0);
  assert.equal(h.writes.length, 0);

  const claimCall = h.calls[0];
  assert.deepEqual(claimCall.body, { name: BRANCH_KEY, sequence: 2002, revision: SHA_2 });
  assert.equal(claimCall.init.headers['Idempotency-Key'], `preview-claim-2002-1-${BRANCH_KEY}`);

  const execCall = h.calls.find(c => c.path === '/v1/environments/env-branch-1/executions');
  assert.ok(execCall.body.command.includes(`export DRIFTVERK_REF='${SHA_2}'`));
  assert.equal(execCall.init.headers['Idempotency-Key'], `preview-exec-2002-1-${BRANCH_KEY}`);
});

test('non-SHA ref is resolved via repos.getCommit (no pulls.get) and used for claim revision and command checkout', async () => {
  const h = harness({
    commitMap: { 'refs/heads/staging': SHA_2.toUpperCase() },
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'refs/heads/staging',
      operation: 'up',
      command: './deploy.sh',
    },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running', workspace_path: '/workspace/web' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-branch-1/executions') {
        return json(201, { data: { id: 'exec-2', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-2') {
        return json(200, { data: { id: 'exec-2', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(result.environmentId, 'env-branch-1');
  assert.equal(h.pullsCalls.length, 0);
  assert.deepEqual(h.commitCalls, [{ owner: 'acme', repo: 'web', ref: 'refs/heads/staging' }]);
  assert.ok(h.logs.includes('phase: resolve-ref'));

  const claimCall = h.calls[0];
  assert.deepEqual(claimCall.body, { name: BRANCH_KEY, sequence: 2002, revision: SHA_2 });

  const execCall = h.calls.find(c => c.path === '/v1/environments/env-branch-1/executions');
  assert.ok(execCall.body.command.includes(`export DRIFTVERK_REF='${SHA_2}'`));

  // Also works for 64-hex SHA without calling repos.getCommit or command.
  const hSha256 = harness({
    inputOverrides: {
      key: BRANCH_KEY,
      ref: SHA_256,
      operation: 'up',
    },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running' } });
      }
    },
  });
  const res256 = await hSha256.go();
  assert.equal(res256.outcome, 'ready');
  assert.equal(hSha256.commitCalls.length, 0);
  assert.deepEqual(hSha256.calls[0].body, { name: BRANCH_KEY, revision: SHA_256 });
});

test('unresolvable or invalid ref fails clearly without calling Driftverk', async () => {
  const hNotFound = harness({
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'nonexistent-branch',
      operation: 'up',
    },
  });
  const resNotFound = await hNotFound.go();
  assert.equal(resNotFound.outcome, 'failed');
  assert.equal(resNotFound.urls, '');
  assert.equal(resNotFound.environmentId, '');
  assert.match(resNotFound.error, /Could not resolve ref "nonexistent-branch"/);
  assert.equal(hNotFound.calls.length, 0);
  assert.equal(hNotFound.pullsCalls.length, 0);

  const hBadSha = harness({
    commitMap: { main: 'not-a-sha' },
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'main',
      operation: 'up',
    },
  });
  const resBadSha = await hBadSha.go();
  assert.equal(resBadSha.outcome, 'failed');
  assert.match(resBadSha.error, /Could not resolve ref "main" to a valid commit SHA/);
  assert.equal(hBadSha.calls.length, 0);
});

test('operation=down without PR event needs only key and sets environment-id on deleted, 404, and absent', async () => {
  // 1) Existing environment deleted.
  const hDel = harness({
    inputOverrides: { key: BRANCH_KEY, operation: 'down' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [{ id: 'env-del-1', preview_claim_key: BRANCH_KEY, preview_template_id: SETUP, state: 'running' }] });
      }
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-del-1') {
        return json(202, { data: {} });
      }
    },
  });
  const resDel = await hDel.go();
  assert.deepEqual(resDel, {
    outcome: 'deleted',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: 'env-del-1',
    error: '',
  });
  assert.equal(hDel.pullsCalls.length, 0);
  assert.equal(hDel.commitCalls.length, 0);
  assert.equal(hDel.writes.length, 0);
  assert.equal(hDel.calls[1].init.headers['Idempotency-Key'], `preview-down-2002-1-${BRANCH_KEY}`);

  // 2) No matching environment -> absent with empty environment-id.
  const hAbsent = harness({
    inputOverrides: { key: BRANCH_KEY, operation: 'down' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [] });
      }
    },
  });
  const resAbsent = await hAbsent.go();
  assert.deepEqual(resAbsent, {
    outcome: 'absent',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: '',
    error: '',
  });
  assert.equal(hAbsent.pullsCalls.length, 0);
  assert.equal(hAbsent.commitCalls.length, 0);

  // 3) Environment found in list, DELETE returns 404 -> absent with environment-id preserved.
  const h404 = harness({
    inputOverrides: { key: BRANCH_KEY, operation: 'down' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [{ id: 'env-gone-2', preview_claim_key: BRANCH_KEY, preview_template_id: SETUP, state: 'running' }] });
      }
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-gone-2') {
        return json(404, { error: { code: 'not_found', message: 'gone' } });
      }
    },
  });
  const res404 = await h404.go();
  assert.deepEqual(res404, {
    outcome: 'absent',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: 'env-gone-2',
    error: '',
  });
});

test('PR event override mixes override only supplied inputs and read the rest from the PR', async () => {
  // 1) PR event + key only: uses custom key, reads PR state & head SHA, posts comment.
  const hKeyOnly = harness({
    context: prContext(),
    prState: 'open',
    prSha: SHA_1,
    inputOverrides: { key: BRANCH_KEY, command: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running', workspace_path: '/app' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-branch-1/executions') {
        return json(201, { data: { id: 'exec-k', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-k') {
        return json(200, { data: { id: 'exec-k', status: 'succeeded', exit_code: 0 } });
      }
    },
  });
  const resKeyOnly = await hKeyOnly.go();
  assert.equal(resKeyOnly.outcome, 'ready');
  assert.equal(hKeyOnly.pullsCalls.length, 1);
  assert.deepEqual(hKeyOnly.calls[0].body, { name: BRANCH_KEY, sequence: 2002, revision: SHA_1 });
  assert.equal(hKeyOnly.writes.length, 1);

  // 2) PR event + ref only: uses default PR key & state from PR, overrides ref.
  const hRefOnly = harness({
    context: prContext(),
    prState: 'open',
    prSha: SHA_1,
    commitMap: { 'feature-tag': SHA_2 },
    inputOverrides: { ref: 'feature-tag' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running' } });
      }
    },
  });
  const resRefOnly = await hRefOnly.go();
  assert.equal(resRefOnly.outcome, 'ready');
  assert.equal(hRefOnly.pullsCalls.length, 1);
  assert.deepEqual(hRefOnly.commitCalls, [{ owner: 'acme', repo: 'web', ref: 'feature-tag' }]);
  assert.deepEqual(hRefOnly.calls[0].body, { name: 'gh-42-pr-7', revision: SHA_2 });
  assert.match(hRefOnly.writes[0].body, new RegExp(`Commit: ${SHA_2.slice(0, 7)}`));

  // 3) PR event + operation=down only: uses default PR key, skips pulls.get, posts comment.
  const hDownOnly = harness({
    context: prContext(),
    inputOverrides: { operation: 'down' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [{ id: 'env-pr-7', preview_claim_key: 'gh-42-pr-7', preview_template_id: SETUP, state: 'running' }] });
      }
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-pr-7') {
        return json(202, { data: {} });
      }
    },
  });
  const resDownOnly = await hDownOnly.go();
  assert.equal(resDownOnly.outcome, 'deleted');
  assert.equal(resDownOnly.environmentId, 'env-pr-7');
  assert.equal(hDownOnly.pullsCalls.length, 0);
  assert.equal(hDownOnly.writes.length, 1);

  // 4) PR event + operation=up on closed PR: forces up, reads PR head SHA via pulls.get.
  const hForceUp = harness({
    context: prContext(),
    prState: 'closed',
    prSha: SHA_1,
    inputOverrides: { operation: 'up' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running' } });
      }
    },
  });
  const resForceUp = await hForceUp.go();
  assert.equal(resForceUp.outcome, 'ready');
  assert.equal(hForceUp.pullsCalls.length, 1);
  assert.deepEqual(hForceUp.calls[0].body, { name: 'gh-42-pr-7' });

  // 5) PR event + key + ref + operation=up: skips pulls.get, still posts PR comment.
  const hAllThree = harness({
    context: prContext(),
    inputOverrides: { key: BRANCH_KEY, ref: SHA_2, operation: 'up' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimMultiPort;
      if (call.method === 'GET' && call.path === '/v1/environments/env-branch-1') {
        return json(200, { data: { id: 'env-branch-1', state: 'running' } });
      }
    },
  });
  const resAllThree = await hAllThree.go();
  assert.equal(resAllThree.outcome, 'ready');
  assert.equal(hAllThree.pullsCalls.length, 0);
  assert.equal(hAllThree.commitCalls.length, 0);
  assert.equal(hAllThree.writes.length, 1);
});

test('invalid operation and invalid custom key are rejected cleanly', async () => {
  assert.equal(parseOperation(''), '');
  assert.equal(parseOperation('up'), 'up');
  assert.equal(parseOperation('DOWN'), 'down');
  assert.throws(() => parseOperation('restart'), /Invalid operation/);

  assert.equal(parseKey(''), '');
  assert.equal(parseKey('branch-staging-1'), 'branch-staging-1');
  assert.equal(parseKey('a'.repeat(63)), 'a'.repeat(63));
  assert.throws(() => parseKey('a'.repeat(64)), /Invalid key/);
  assert.throws(() => parseKey('UpperCase'), /Invalid key/);
  assert.throws(() => parseKey('bad/path'), /Invalid key/);
  assert.throws(() => parseKey('../escape'), /Invalid key/);
  assert.throws(() => parseKey('has space'), /Invalid key/);

  // Invalid operation without PR event.
  const hBadOp = harness({
    inputOverrides: { key: BRANCH_KEY, ref: SHA_1, operation: 'destroy' },
  });
  const resBadOp = await hBadOp.go();
  assert.equal(resBadOp.outcome, 'failed');
  assert.match(resBadOp.error, /Invalid operation "destroy": use up, down, or keep-alive/);
  assert.equal(hBadOp.calls.length, 0);

  // Invalid operation with PR event.
  const hBadOpPr = harness({
    context: prContext(),
    inputOverrides: { operation: 'sync' },
  });
  const resBadOpPr = await hBadOpPr.go();
  assert.equal(resBadOpPr.outcome, 'failed');
  assert.match(resBadOpPr.error, /Invalid operation "sync": use up, down, or keep-alive/);
  assert.equal(hBadOpPr.pullsCalls.length, 0);
  assert.equal(hBadOpPr.calls.length, 0);

  // Valid custom key format rejected by control plane surfaces redacted error.
  const hControlPlaneReject = harness({
    inputOverrides: { key: 'branch-staging', ref: SHA_1, operation: 'up' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(400, { error: { code: 'invalid_key', message: `Key branch-staging rejected for ${API_KEY}` } });
      }
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [] });
      }
    },
  });
  const resReject = await hControlPlaneReject.go();
  assert.equal(resReject.outcome, 'failed');
  assert.match(resReject.error, /Claiming preview failed with HTTP 400: invalid_key: Key branch-staging rejected for \[redacted\]/);
  assert.ok(!resReject.error.includes(API_KEY));
});

test('missing inputs without a pull_request event fail clearly naming the missing input(s)', async () => {
  const cases = [
    { inputOverrides: {}, expected: /only runs on pull_request events/ },
    { inputOverrides: { key: BRANCH_KEY }, expected: /without a pull_request event: operation/ },
    { inputOverrides: { operation: 'down' }, expected: /without a pull_request event: key/ },
    { inputOverrides: { operation: 'up' }, expected: /without a pull_request event: key, ref/ },
    { inputOverrides: { key: BRANCH_KEY, operation: 'up' }, expected: /without a pull_request event: ref/ },
    { inputOverrides: { ref: SHA_1 }, expected: /without a pull_request event: key, operation/ },
  ];

  for (const { inputOverrides, expected } of cases) {
    const h = harness({ inputOverrides });
    const res = await h.go();
    assert.equal(res.outcome, 'failed');
    assert.equal(res.urls, '');
    assert.equal(res.environmentId, '');
    assert.match(res.error, expected);
    assert.equal(h.calls.length, 0);
    assert.equal(h.pullsCalls.length, 0);
    assert.equal(h.writes.length, 0);
  }
});

test('formatUrlsOutput formats public https port links as JSON object or empty string', () => {
  assert.equal(formatUrlsOutput([]), '');
  assert.equal(
    formatUrlsOutput([
      { port: 4000, url: 'https://4000.acme.test/' },
      { port: 8080, url: 'https://8080.acme.test/' },
      { port: 9000, url: 'http://insecure.acme.test/' },
    ]),
    '{"4000":"https://4000.acme.test/","8080":"https://8080.acme.test/"}',
  );
});
