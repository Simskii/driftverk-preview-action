import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parseAlias } from '../src/preview.js';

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
    runId: 4001,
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
    runId: 4002,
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

test('parseAlias validates, trims, and rejects invalid aliases without normalizing', () => {
  assert.equal(parseAlias(undefined), '');
  assert.equal(parseAlias(null), '');
  assert.equal(parseAlias(''), '');
  assert.equal(parseAlias('   \t\n  '), '');

  assert.equal(parseAlias('a'), 'a');
  assert.equal(parseAlias('0'), '0');
  assert.equal(parseAlias('ab'), 'ab');
  assert.equal(parseAlias('acme-web-staging'), 'acme-web-staging');
  assert.equal(parseAlias('  acme-web-1  '), 'acme-web-1');
  assert.equal(parseAlias('a'.repeat(57)), 'a'.repeat(57));
  assert.equal(parseAlias(`a${'-'.repeat(55)}9`), `a${'-'.repeat(55)}9`);

  const invalid = [
    'Acme-Web',
    'ACME',
    '-acme',
    'acme-',
    '-',
    'a'.repeat(58),
    'acme_web',
    'acme.web',
    'acme/web',
    'acme web',
  ];
  for (const value of invalid) {
    assert.throws(() => parseAlias(value), /Invalid alias/, `expected "${value}" to be rejected`);
  }
});

test('alias is sent in claim body when set and trimmed of surrounding whitespace', async () => {
  const h = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      ref: SHA_1,
      operation: 'up',
      alias: '  acme-web-staging  ',
    },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(200, {
          data: {
            environment_id: 'env-alias-1',
            source: 'spare',
            preview_url: 'https://8080-acme-web-staging.acme.test/',
            preview_urls: { 8080: 'https://8080-acme-web-staging.acme.test/' },
          },
        });
      }
      if (call.method === 'GET' && call.path === '/v1/environments/env-alias-1') {
        return json(200, { data: { id: 'env-alias-1', state: 'running', active_operation: null } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'ready',
    url: 'https://8080-acme-web-staging.acme.test/',
    customUrl: '',
    urls: '{"8080":"https://8080-acme-web-staging.acme.test/"}',
    environmentId: 'env-alias-1',
    error: '',
  });
  assert.deepEqual(h.calls[0].body, {
    name: BRANCH_KEY,
    revision: SHA_1,
    alias: 'acme-web-staging',
  });
});

test('alias is omitted from claim body when empty or whitespace-only', async () => {
  for (const alias of [undefined, '', '   ']) {
    const h = harness({
      inputOverrides: { alias },
      handler: call => {
        if (call.method === 'POST' && call.path.endsWith('/claim')) {
          return json(200, {
            data: {
              environment_id: 'env-1',
              source: 'spare',
              preview_url: 'https://8080-uuid.acme.test/',
              preview_urls: { 8080: 'https://8080-uuid.acme.test/' },
            },
          });
        }
        if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
          return json(200, { data: { id: 'env-1', state: 'running', active_operation: null } });
        }
      },
    });

    const result = await h.go();
    assert.equal(result.outcome, 'ready');
    assert.deepEqual(h.calls[0].body, { name: 'gh-42-pr-7' });
    assert.equal('alias' in h.calls[0].body, false);
  }
});

test('invalid alias is rejected locally before any network calls', async () => {
  // Explicit operation=up without PR: zero GitHub or Driftverk calls.
  const hBranch = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'staging',
      operation: 'up',
      alias: 'Acme-Web',
    },
  });
  const resBranch = await hBranch.go();
  assert.equal(resBranch.outcome, 'failed');
  assert.match(resBranch.error, /Invalid alias "Acme-Web"/);
  assert.equal(hBranch.calls.length, 0);
  assert.equal(hBranch.commitCalls.length, 0);
  assert.equal(hBranch.pullsCalls.length, 0);

  // Explicit operation=up on PR: fails before pulls.get and Driftverk fetch.
  const hPrExplicit = harness({
    context: prContext(),
    inputOverrides: {
      operation: 'up',
      alias: '-leading-hyphen',
    },
  });
  const resPrExplicit = await hPrExplicit.go();
  assert.equal(resPrExplicit.outcome, 'failed');
  assert.match(resPrExplicit.error, /Invalid alias "-leading-hyphen"/);
  assert.equal(hPrExplicit.pullsCalls.length, 0);
  assert.equal(hPrExplicit.calls.length, 0);

  // Implicit operation on open PR: fails before ref resolution and Driftverk claim, and comments.
  const hPrImplicit = harness({
    context: prContext(),
    prState: 'open',
    inputOverrides: {
      ref: 'feature-branch',
      alias: 'trailing-hyphen-',
    },
  });
  const resPrImplicit = await hPrImplicit.go();
  assert.equal(resPrImplicit.outcome, 'failed');
  assert.match(resPrImplicit.error, /Invalid alias "trailing-hyphen-"/);
  assert.equal(hPrImplicit.commitCalls.length, 0);
  assert.equal(hPrImplicit.calls.length, 0);
  assert.equal(hPrImplicit.writes.length, 1);
  assert.match(hPrImplicit.writes[0].body, /failed: Invalid alias "trailing-hyphen-"/);
});

test('409 preview_alias_in_use surfaces redacted server message in result and sticky comment', async () => {
  const h = harness({
    context: prContext(),
    inputOverrides: { alias: 'acme-web-main' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(409, {
          error: {
            code: 'preview_alias_in_use',
            message: `Alias "acme-web-main" is already in use by another preview (${API_KEY})`,
          },
        });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(
    result.error,
    'Claiming preview failed with HTTP 409: preview_alias_in_use: Alias "acme-web-main" is already in use by another preview ([redacted])',
  );
  assert.ok(!result.error.includes(API_KEY));
  assert.equal(h.calls.length, 1);
  assert.equal(h.writes.length, 1);
  assert.match(h.writes[0].body, /failed: Claiming preview failed with HTTP 409: preview_alias_in_use: Alias "acme-web-main" is already in use by another preview \(\[redacted\]\)/);
});

test('alias is ignored for operation down (explicit and closed PR) and keep-alive', async () => {
  // 1) Explicit operation=down without PR (even with an alias that would fail up validation).
  const hDown = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      operation: 'down',
      alias: 'Invalid_Alias_Ignored',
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

  // 2) Closed PR (implicit down) ignores alias.
  const hClosedPr = harness({
    context: prContext(),
    prState: 'closed',
    inputOverrides: { alias: 'acme-pr-7' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [] });
      }
    },
  });
  const resClosedPr = await hClosedPr.go();
  assert.equal(resClosedPr.outcome, 'absent');
  assert.equal(resClosedPr.error, '');

  // 3) operation=keep-alive ignores alias.
  const hKeepAlive = harness({
    context: nonPrContext(),
    openPulls: [
      { number: 7, state: 'open', head: { repo: { id: 42, full_name: 'acme/web' } }, base: { repo: { id: 42, full_name: 'acme/web' } } },
    ],
    inputOverrides: {
      operation: 'keep-alive',
      alias: 'Invalid_Alias_Ignored',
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
