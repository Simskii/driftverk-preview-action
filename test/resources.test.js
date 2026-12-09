import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parseCpu, parseMemory } from '../src/preview.js';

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
    runId: 5001,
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
    runId: 5002,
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

function claimSuccessHandler({ cpu, memoryMb } = {}) {
  return call => {
    if (call.method === 'POST' && call.path.endsWith('/claim')) {
      const data = {
        environment_id: 'env-sized-1',
        source: 'spare',
        preview_url: 'https://8080-preview.example.com/',
        preview_urls: { 8080: 'https://8080-preview.example.com/' },
      };
      if (cpu !== undefined) data.cpu = cpu;
      if (memoryMb !== undefined) data.memory_mb = memoryMb;
      return json(200, { data });
    }
    if (call.method === 'GET' && call.path === '/v1/environments/env-sized-1') {
      return json(200, { data: { id: 'env-sized-1', state: 'running', active_operation: null } });
    }
  };
}

test('parseCpu accepts allowed plain integers, returns null when empty, and rejects invalid values', () => {
  assert.equal(parseCpu(undefined), null);
  assert.equal(parseCpu(null), null);
  assert.equal(parseCpu(''), null);
  assert.equal(parseCpu('   \t\n  '), null);

  for (const n of [1, 2, 4, 8]) {
    assert.equal(parseCpu(n), n);
    assert.equal(parseCpu(String(n)), n);
    assert.equal(parseCpu(`  ${n}  `), n);
  }

  for (const withUnit of ['2vcpu', '2 vCPU', '4cores', '1.5vcpu']) {
    assert.throws(() => parseCpu(withUnit), /Invalid cpu.*omit units/i, `expected "${withUnit}" to mention units`);
  }

  for (const invalid of [0, '0', 3, '3', 6, '6', 16, '16', -2, '-2', 2.5, '2.5', '2.0', '02', '+2', '2e0', '0x2', NaN, Infinity, 'abc']) {
    assert.throws(() => parseCpu(invalid), /Invalid cpu/, `expected "${invalid}" to be rejected`);
  }
});

test('parseMemory accepts allowed plain integer GB values, returns null when empty, and rejects invalid values', () => {
  assert.equal(parseMemory(undefined), null);
  assert.equal(parseMemory(null), null);
  assert.equal(parseMemory(''), null);
  assert.equal(parseMemory('   \t\n  '), null);

  for (const n of [1, 2, 4, 8, 16]) {
    assert.equal(parseMemory(n), n);
    assert.equal(parseMemory(String(n)), n);
    assert.equal(parseMemory(`  ${n}  `), n);
  }

  for (const withUnit of ['2gb', '2GB', '2 GB', '4GiB', '2048mb', '2048MB', '1.5GB']) {
    assert.throws(() => parseMemory(withUnit), /Invalid memory.*omit units.*GB/i, `expected "${withUnit}" to mention units`);
  }

  for (const invalid of [0, '0', 3, '3', 6, '6', 12, '12', 32, '32', 2048, '2048', -4, '-4', 2.5, '2.5', '2.0', '02', '+2', '2e0', NaN, Infinity, 'abc']) {
    assert.throws(() => parseMemory(invalid), /Invalid memory/, `expected "${invalid}" to be rejected`);
  }
});

test('cpu and memory inputs map to cpu and memory_mb in claim request body', async () => {
  const h = harness({
    inputOverrides: { cpu: '2', memory: '2' },
    handler: claimSuccessHandler({ cpu: 2, memoryMb: 2048 }),
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(result.environmentId, 'env-sized-1');
  assert.deepEqual(h.calls[0].body, {
    name: 'gh-42-pr-7',
    cpu: 2,
    memory_mb: 2048,
  });

  // Verify all allowed cpu and memory GB -> MB conversions.
  const pairs = [
    ['1', '1', 1, 1024],
    ['2', '4', 2, 4096],
    ['4', '8', 4, 8192],
    ['8', '16', 8, 16384],
  ];
  for (const [cpuIn, memIn, expectedCpu, expectedMemMb] of pairs) {
    const runHarness = harness({
      inputOverrides: { cpu: ` ${cpuIn} `, memory: ` ${memIn} ` },
      handler: claimSuccessHandler({ cpu: expectedCpu, memoryMb: expectedMemMb }),
    });
    const res = await runHarness.go();
    assert.equal(res.outcome, 'ready');
    assert.deepEqual(runHarness.calls[0].body, {
      name: 'gh-42-pr-7',
      cpu: expectedCpu,
      memory_mb: expectedMemMb,
    });
  }
});

test('cpu and memory can be set independently and omitted keys are absent from claim body', async () => {
  // Only cpu set.
  const hCpuOnly = harness({
    inputOverrides: { cpu: '4', memory: '' },
    handler: claimSuccessHandler(),
  });
  const resCpuOnly = await hCpuOnly.go();
  assert.equal(resCpuOnly.outcome, 'ready');
  assert.deepEqual(hCpuOnly.calls[0].body, { name: 'gh-42-pr-7', cpu: 4 });
  assert.equal('memory_mb' in hCpuOnly.calls[0].body, false);

  // Only memory set.
  const hMemOnly = harness({
    inputOverrides: { cpu: '  ', memory: '8' },
    handler: claimSuccessHandler(),
  });
  const resMemOnly = await hMemOnly.go();
  assert.equal(resMemOnly.outcome, 'ready');
  assert.deepEqual(hMemOnly.calls[0].body, { name: 'gh-42-pr-7', memory_mb: 8192 });
  assert.equal('cpu' in hMemOnly.calls[0].body, false);

  // Both omitted / empty / whitespace-only.
  for (const [cpu, memory] of [[undefined, undefined], ['', ''], ['   ', '\t']]) {
    const hNeither = harness({
      inputOverrides: { cpu, memory },
      handler: claimSuccessHandler(),
    });
    const resNeither = await hNeither.go();
    assert.equal(resNeither.outcome, 'ready');
    assert.deepEqual(hNeither.calls[0].body, { name: 'gh-42-pr-7' });
    assert.equal('cpu' in hNeither.calls[0].body, false);
    assert.equal('memory_mb' in hNeither.calls[0].body, false);
  }
});

test('invalid cpu and memory are rejected locally before any API calls', async () => {
  // Explicit operation=up without PR: zero GitHub or Driftverk calls.
  const hBranchCpu = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      ref: 'staging',
      operation: 'up',
      cpu: '3',
    },
  });
  const resBranchCpu = await hBranchCpu.go();
  assert.equal(resBranchCpu.outcome, 'failed');
  assert.match(resBranchCpu.error, /Invalid cpu "3"/);
  assert.equal(hBranchCpu.calls.length, 0);
  assert.equal(hBranchCpu.commitCalls.length, 0);
  assert.equal(hBranchCpu.pullsCalls.length, 0);

  // Explicit operation=up on PR with unit suffix on memory: fails before pulls.get and Driftverk fetch.
  const hPrExplicit = harness({
    context: prContext(),
    inputOverrides: {
      operation: 'up',
      memory: '2GB',
    },
  });
  const resPrExplicit = await hPrExplicit.go();
  assert.equal(resPrExplicit.outcome, 'failed');
  assert.match(resPrExplicit.error, /Invalid memory "2GB".*omit units/i);
  assert.equal(hPrExplicit.pullsCalls.length, 0);
  assert.equal(hPrExplicit.calls.length, 0);

  // Implicit operation on open PR: fails before ref resolution and Driftverk claim, and posts comment.
  const hPrImplicit = harness({
    context: prContext(),
    prState: 'open',
    inputOverrides: {
      ref: 'feature-branch',
      memory: '2048',
    },
  });
  const resPrImplicit = await hPrImplicit.go();
  assert.equal(resPrImplicit.outcome, 'failed');
  assert.match(resPrImplicit.error, /Invalid memory "2048"/);
  assert.equal(hPrImplicit.commitCalls.length, 0);
  assert.equal(hPrImplicit.calls.length, 0);
  assert.equal(hPrImplicit.writes.length, 1);
  assert.match(hPrImplicit.writes[0].body, /failed: Invalid memory "2048"/);
});

test('cpu and memory are ignored for operation down (explicit and closed PR) and keep-alive', async () => {
  // 1) Explicit operation=down without PR ignores even invalid cpu/memory values.
  const hDown = harness({
    context: nonPrContext(),
    inputOverrides: {
      key: BRANCH_KEY,
      operation: 'down',
      cpu: '99vcpu',
      memory: '2GB',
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

  // 2) Closed PR (implicit down) ignores cpu/memory.
  const hClosedPr = harness({
    context: prContext(),
    prState: 'closed',
    inputOverrides: { cpu: '2', memory: '2GB' },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [] });
      }
    },
  });
  const resClosedPr = await hClosedPr.go();
  assert.equal(resClosedPr.outcome, 'absent');
  assert.equal(resClosedPr.error, '');

  // 3) operation=keep-alive ignores cpu/memory.
  const hKeepAlive = harness({
    context: nonPrContext(),
    openPulls: [
      { number: 7, state: 'open', head: { repo: { id: 42, full_name: 'acme/web' } }, base: { repo: { id: 42, full_name: 'acme/web' } } },
    ],
    inputOverrides: {
      operation: 'keep-alive',
      cpu: 'invalid',
      memory: '2048MB',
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
