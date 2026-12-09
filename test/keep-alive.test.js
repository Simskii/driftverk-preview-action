import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parseKeys, parseOperation } from '../src/preview.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';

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
    const response = await handler(call, calls);
    if (!response) throw new Error(`Unexpected request ${call.method} ${url}`);
    return response;
  };
  return { fetch, calls };
}

function sameRepoPr(number, { repoId = 42, fullName = 'acme/web' } = {}) {
  return {
    number,
    state: 'open',
    head: { repo: { id: repoId, full_name: fullName } },
    base: { repo: { id: repoId, full_name: fullName } },
  };
}

function forkPr(number, { headRepoId = 999, headFullName = 'contributor/web', baseRepoId = 42, baseFullName = 'acme/web' } = {}) {
  return {
    number,
    state: 'open',
    head: { repo: headRepoId === null ? null : { id: headRepoId, full_name: headFullName } },
    base: { repo: { id: baseRepoId, full_name: baseFullName } },
  };
}

function mockOctokit({ prPages = [[]], repoId = 42 } = {}) {
  const paginateCalls = [];
  const listPageCalls = [];
  const repoGetCalls = [];
  const commentWrites = [];
  const pullsGetCalls = [];

  const pullsList = async args => {
    listPageCalls.push(args);
    const page = args.page ?? 1;
    return { data: prPages[page - 1] ?? [] };
  };

  const octokit = {
    paginate: async (fn, params) => {
      paginateCalls.push({ fn, params });
      const results = [];
      for (let page = 1; page <= prPages.length; page++) {
        const { data } = await fn({ ...params, page });
        results.push(...data);
      }
      return results;
    },
    rest: {
      pulls: {
        list: pullsList,
        get: async args => {
          pullsGetCalls.push(args);
          return { data: { state: 'open', head: { sha: '0'.repeat(40) } } };
        },
      },
      repos: {
        get: async args => {
          repoGetCalls.push(args);
          return { data: { id: repoId } };
        },
      },
      issues: {
        listComments: () => {},
        createComment: async args => { commentWrites.push(args); },
        updateComment: async args => { commentWrites.push(args); },
      },
    },
  };
  return { octokit, paginateCalls, listPageCalls, repoGetCalls, commentWrites, pullsGetCalls, pullsList };
}

function scheduleContext({ includePayloadRepo = true, repoId = 42 } = {}) {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 3003,
    runAttempt: 2,
    serverUrl: 'https://github.com',
    apiUrl: 'https://api.github.test',
    payload: includePayloadRepo ? { repository: { id: repoId } } : { schedule: '0 */6 * * *' },
  };
}

function harness({
  handler,
  context = scheduleContext(),
  prPages = [[]],
  repoId = 42,
  inputOverrides = {},
  timeoutMs = 60_000,
} = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const gh = mockOctokit({ prPages, repoId });
  let clock = 1_000;
  const logs = { info: [], notice: [], warning: [], error: [] };
  const log = {
    info: m => logs.info.push(m),
    notice: m => logs.notice.push(m),
    warning: m => logs.warning.push(m),
    error: m => logs.error.push(m),
  };
  return {
    calls,
    logs,
    ...gh,
    go: () => run({
      inputs: {
        apiKey: API_KEY,
        githubToken: GH_TOKEN,
        apiUrl: 'https://api.acme.test',
        timeoutMs,
        operation: 'keep-alive',
        ...inputOverrides,
      },
      context,
      octokit: gh.octokit,
      fetch,
      log,
      sleep: async ms => { clock += ms; },
      now: () => clock,
    }),
  };
}

test('parseOperation accepts keep-alive and rejects unknown operations with updated error message', () => {
  assert.equal(parseOperation('keep-alive'), 'keep-alive');
  assert.equal(parseOperation('  KEEP-ALIVE  '), 'keep-alive');
  assert.throws(
    () => parseOperation('refresh'),
    /Invalid operation "refresh": use up, down, or keep-alive/,
  );
});

test('parseKeys trims, skips blanks, dedupes preserving order, and rejects invalid keys', () => {
  assert.deepEqual(parseKeys(''), []);
  assert.deepEqual(parseKeys(undefined), []);
  assert.deepEqual(parseKeys('  \n\r\n  '), []);
  assert.deepEqual(
    parseKeys('  acme-staging \n\n gh-42-pr-9 \r\n acme-staging \n acme-demo\n'),
    ['acme-staging', 'gh-42-pr-9', 'acme-demo'],
  );
  assert.throws(() => parseKeys('acme-staging\nUpperCase'), /Invalid key "UpperCase"/);
  assert.throws(() => parseKeys('has space'), /Invalid key "has space"/);
  assert.throws(() => parseKeys('a'.repeat(64)), /Invalid key/);
});

test('keep-alive renews open PRs and extra keys without a pull_request event and uses repos.get when payload omits repository id', async () => {
  const h = harness({
    context: scheduleContext({ includePayloadRepo: false }),
    repoId: 42,
    prPages: [[sameRepoPr(4)]],
    inputOverrides: {
      keys: '  acme-staging  \n\n  acme-staging\n',
      command: 'echo should-not-run',
      comment: true,
    },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-pr-4', preview_claim_key: 'gh-42-pr-4', preview_template_id: SETUP, state: 'running' },
            { id: 'env-staging', preview_claim_key: 'acme-staging', preview_template_id: 'other-setup', state: 'stopped' },
          ],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-pr-4/keep-alive') {
        return json(200, { data: { environment_id: 'env-pr-4', expires_at: '2026-12-09T12:00:00Z' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-staging/keep-alive') {
        return json(200, { data: { environment_id: 'env-staging', expires_at: '2026-12-09T18:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'renewed',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: '',
    error: '',
    renewed: 2,
    skipped: 0,
    failed: 0,
    keepAliveSummary: JSON.stringify({
      renewed: ['gh-42-pr-4', 'acme-staging'],
      skipped: [],
      failed: [],
    }),
  });

  assert.deepEqual(h.repoGetCalls, [{ owner: 'acme', repo: 'web' }]);
  assert.equal(h.pullsGetCalls.length, 0);
  assert.equal(h.commentWrites.length, 0);

  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 2);
  const idem0 = postCalls[0].init.headers['Idempotency-Key'];
  const idem1 = postCalls[1].init.headers['Idempotency-Key'];
  assert.ok(idem0 && idem1 && idem0 !== idem1);
  assert.match(idem0, /3003-2-gh-42-pr-4/);
  assert.match(idem1, /3003-2-acme-staging/);
  assert.equal(postCalls[0].init.headers.Authorization, `Bearer ${API_KEY}`);

  assert.ok(h.logs.info.includes('keep-alive gh-42-pr-4: renewed (expires 2026-12-09T12:00:00Z)'));
  assert.ok(h.logs.info.includes('keep-alive acme-staging: renewed (expires 2026-12-09T18:00:00Z)'));
});

test('keep-alive skips missing environments, 404, and 409 preview_cleanup_pending', async () => {
  const h = harness({
    prPages: [[sameRepoPr(1), sameRepoPr(2), sameRepoPr(3), sameRepoPr(4)]],
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-1', preview_claim_key: 'gh-42-pr-1', preview_template_id: SETUP, state: 'running' },
            // gh-42-pr-2 is missing (only a deleted record exists)
            { id: 'env-2-del', preview_claim_key: 'gh-42-pr-2', preview_template_id: SETUP, state: 'deleted' },
            { id: 'env-3', preview_claim_key: 'gh-42-pr-3', preview_template_id: SETUP, state: 'running' },
            { id: 'env-4', preview_claim_key: 'gh-42-pr-4', preview_template_id: SETUP, state: 'running' },
          ],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/keep-alive') {
        return json(200, { data: { environment_id: 'env-1', expires_at: '2026-12-10T00:00:00Z' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-3/keep-alive') {
        return json(404, { error: { message: 'Claimed preview not found' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-4/keep-alive') {
        return json(409, { error: { code: 'preview_cleanup_pending', message: 'Preview is being deleted' } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'renewed',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: '',
    error: '',
    renewed: 1,
    skipped: 3,
    failed: 0,
    keepAliveSummary: JSON.stringify({
      renewed: ['gh-42-pr-1'],
      skipped: ['gh-42-pr-2', 'gh-42-pr-3', 'gh-42-pr-4'],
      failed: [],
    }),
  });
  assert.ok(h.logs.info.some(l => l.startsWith('keep-alive gh-42-pr-2: skipped')));
  assert.ok(h.logs.info.some(l => l.startsWith('keep-alive gh-42-pr-3: skipped')));
  assert.ok(h.logs.info.some(l => l.startsWith('keep-alive gh-42-pr-4: skipped (preview_cleanup_pending)')));
  assert.equal(h.repoGetCalls.length, 0);
});

test('keep-alive continues past a failing key and fails at the end with full summary', async () => {
  const h = harness({
    prPages: [[sameRepoPr(10), sameRepoPr(11), sameRepoPr(12)]],
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-10', preview_claim_key: 'gh-42-pr-10', preview_template_id: SETUP, state: 'running' },
            { id: 'env-11', preview_claim_key: 'gh-42-pr-11', preview_template_id: SETUP, state: 'running' },
            { id: 'env-12', preview_claim_key: 'gh-42-pr-12', preview_template_id: SETUP, state: 'running' },
          ],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-10/keep-alive') {
        return json(200, { data: { environment_id: 'env-10', expires_at: '2026-12-10T01:00:00Z' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-11/keep-alive') {
        return json(500, { error: { code: 'internal_error', message: `boom for ${API_KEY}` } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-12/keep-alive') {
        return json(200, { data: { environment_id: 'env-12', expires_at: '2026-12-10T02:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.renewed, 2);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 1);
  assert.deepEqual(JSON.parse(result.keepAliveSummary), {
    renewed: ['gh-42-pr-10', 'gh-42-pr-12'],
    skipped: [],
    failed: ['gh-42-pr-11'],
  });
  assert.match(result.error, /gh-42-pr-11/);
  assert.ok(h.logs.error.some(l => l.includes('keep-alive gh-42-pr-11: failed') && !l.includes(API_KEY)));
  assert.ok(h.logs.info.includes('keep-alive gh-42-pr-12: renewed (expires 2026-12-10T02:00:00Z)'));
});

test('keep-alive retries transient network error while keeping the same Idempotency-Key', async () => {
  let attempts = 0;
  const seenKeys = [];
  const h = harness({
    prPages: [[sameRepoPr(7)]],
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [{ id: 'env-7', preview_claim_key: 'gh-42-pr-7', preview_template_id: SETUP, state: 'running' }],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-7/keep-alive') {
        attempts++;
        seenKeys.push(call.init.headers['Idempotency-Key']);
        if (attempts === 1) {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'reset' } });
        }
        return json(200, { data: { environment_id: 'env-7', expires_at: '2026-12-10T03:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'renewed');
  assert.equal(result.renewed, 1);
  assert.equal(attempts, 2);
  assert.equal(seenKeys[0], seenKeys[1]);
});

test('keep-alive excludes fork PRs and deduplicates open PRs with extra keys preserving order', async () => {
  const h = harness({
    prPages: [[
      sameRepoPr(5),
      forkPr(6),
      forkPr(7, { headRepoId: null }),
      sameRepoPr(8),
    ]],
    inputOverrides: {
      keys: 'gh-42-pr-8\nacme-staging\ngh-42-pr-5\nacme-demo',
    },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-5', preview_claim_key: 'gh-42-pr-5', preview_template_id: SETUP, state: 'running' },
            { id: 'env-6', preview_claim_key: 'gh-42-pr-6', preview_template_id: SETUP, state: 'running' },
            { id: 'env-7', preview_claim_key: 'gh-42-pr-7', preview_template_id: SETUP, state: 'running' },
            { id: 'env-8', preview_claim_key: 'gh-42-pr-8', preview_template_id: SETUP, state: 'running' },
            { id: 'env-staging', preview_claim_key: 'acme-staging', preview_template_id: SETUP, state: 'running' },
            { id: 'env-demo', preview_claim_key: 'acme-demo', preview_template_id: SETUP, state: 'running' },
          ],
        });
      }
      if (call.method === 'POST' && call.path.endsWith('/keep-alive')) {
        return json(200, { data: { environment_id: 'ok', expires_at: '2026-12-10T04:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'renewed');
  assert.equal(result.renewed, 4);
  assert.deepEqual(JSON.parse(result.keepAliveSummary), {
    renewed: ['gh-42-pr-5', 'gh-42-pr-8', 'acme-staging', 'acme-demo'],
    skipped: [],
    failed: [],
  });
  const postedPaths = h.calls.filter(c => c.method === 'POST').map(c => c.path);
  assert.deepEqual(postedPaths, [
    '/v1/environments/env-5/keep-alive',
    '/v1/environments/env-8/keep-alive',
    '/v1/environments/env-staging/keep-alive',
    '/v1/environments/env-demo/keep-alive',
  ]);
});

test('keep-alive paginates open PRs via octokit.paginate(pulls.list, { owner, repo, state: open, per_page: 100 })', async () => {
  const h = harness({
    prPages: [
      [sameRepoPr(1), sameRepoPr(2)],
      [sameRepoPr(3)],
    ],
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-1', preview_claim_key: 'gh-42-pr-1', state: 'running' },
            { id: 'env-2', preview_claim_key: 'gh-42-pr-2', state: 'running' },
            { id: 'env-3', preview_claim_key: 'gh-42-pr-3', state: 'running' },
          ],
        });
      }
      if (call.method === 'POST' && call.path.endsWith('/keep-alive')) {
        return json(200, { data: { environment_id: 'ok', expires_at: '2026-12-10T05:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'renewed');
  assert.equal(result.renewed, 3);
  assert.deepEqual(JSON.parse(result.keepAliveSummary).renewed, ['gh-42-pr-1', 'gh-42-pr-2', 'gh-42-pr-3']);
  assert.equal(h.paginateCalls.length, 1);
  assert.equal(h.paginateCalls[0].fn, h.pullsList);
  assert.deepEqual(h.paginateCalls[0].params, {
    owner: 'acme',
    repo: 'web',
    state: 'open',
    per_page: 100,
  });
  assert.equal(h.listPageCalls.length, 2);
});

test('keep-alive with zero targets succeeds with a notice without calling Driftverk', async () => {
  const h = harness({
    prPages: [[forkPr(99)]],
    inputOverrides: { keys: '  \n  ' },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'renewed',
    url: '',
    customUrl: '',
    urls: '',
    environmentId: '',
    error: '',
    renewed: 0,
    skipped: 0,
    failed: 0,
    keepAliveSummary: JSON.stringify({ renewed: [], skipped: [], failed: [] }),
  });
  assert.equal(h.calls.length, 0);
  assert.ok(h.logs.notice.some(n => /No preview targets/i.test(n)));
});

test('keep-alive rejects invalid keys input without calling GitHub or Driftverk', async () => {
  const h = harness({
    prPages: [[sameRepoPr(1)]],
    inputOverrides: { keys: 'acme-staging\nbad/key' },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /Invalid key "bad\/key"/);
  assert.equal(h.paginateCalls.length, 0);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(JSON.parse(result.keepAliveSummary), { renewed: [], skipped: [], failed: [] });
});

test('keep-alive filters by project-setup when provided', async () => {
  const h = harness({
    prPages: [[sameRepoPr(1), sameRepoPr(2)]],
    inputOverrides: { projectSetup: SETUP },
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [
            { id: 'env-1', preview_claim_key: 'gh-42-pr-1', preview_template_id: SETUP, state: 'running' },
            { id: 'env-2', preview_claim_key: 'gh-42-pr-2', preview_template_id: 'other-setup', state: 'running' },
          ],
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/keep-alive') {
        return json(200, { data: { environment_id: 'env-1', expires_at: '2026-12-10T06:00:00Z' } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'renewed');
  assert.deepEqual(JSON.parse(result.keepAliveSummary), {
    renewed: ['gh-42-pr-1'],
    skipped: ['gh-42-pr-2'],
    failed: [],
  });
});
