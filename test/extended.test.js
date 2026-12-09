import test from 'node:test';
import assert from 'node:assert/strict';
import { run, parseBoolean } from '../src/preview.js';
import { MARKER, commentBody, parsePortLabels } from '../src/comment.js';
import { buildUpdateCommand, shellLiteral } from '../src/execution.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const KEY = 'gh-42-pr-7';
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

function json(status, body) {
  return { status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : JSON.stringify(body)) };
}

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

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

function mockOctokit({ state = 'open', sha = HEAD_SHA, comments = [] } = {}) {
  const writes = [];
  let pullsGetCalls = 0;
  const octokit = {
    paginate: async () => comments,
    rest: {
      pulls: {
        get: async () => {
          pullsGetCalls++;
          return { data: { state, head: sha ? { sha } : undefined } };
        },
      },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes, getPullsGetCalls: () => pullsGetCalls };
}

function context({ fork = false, runId = 1001 } = {}) {
  return {
    repo: { owner: 'acme', repo: 'app' },
    runId,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    payload: {
      repository: { id: 42 },
      pull_request: { number: 7, head: { repo: { full_name: fork ? 'someone/app' : 'acme/app' } } },
    },
  };
}

function harness({
  handler, prState = 'open', sha = HEAD_SHA, comments = [], timeoutMs = 60_000,
  inputOverrides = {}, fork = false, runId = 1001,
} = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes, getPullsGetCalls } = mockOctokit({ state: prState, sha, comments });
  let clock = 0;
  const logs = [];
  const notices = [];
  const warnings = [];
  const log = {
    info: m => logs.push(m),
    notice: m => { logs.push(m); notices.push(m); },
    warning: m => { logs.push(m); warnings.push(m); },
    error: m => logs.push(m),
  };
  return {
    calls, writes, logs, notices, warnings, getPullsGetCalls,
    getClock: () => clock,
    go: () => run({
      inputs: {
        apiKey: API_KEY,
        githubToken: GH_TOKEN,
        projectSetup: SETUP,
        apiUrl: 'https://api.acme.test',
        timeoutMs,
        ...inputOverrides,
      },
      context: context({ fork, runId }),
      octokit,
      fetch,
      log,
      sleep: async ms => { clock += ms; },
      now: () => clock,
    }),
  };
}

const claimOk = json(200, {
  data: {
    environment_id: 'env-1',
    operation_id: 'op-1',
    source: 'spare',
    preview_url: 'https://8080-p.acme.test/',
    preview_urls: { 8080: 'https://8080-p.acme.test/' },
  },
});

test('command success sends exact claim and execution bodies including quoting, cwd, remaining timeout_seconds, and preview_sequence', async () => {
  let envPolls = 0;
  let execPolls = 0;
  const cmd = "echo 'hello world' && ./deploy.sh";
  const h = harness({
    timeoutMs: 60_000,
    inputOverrides: { command: cmd },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/prepared-preview/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, {
          data: {
            id: 'env-1',
            state: ++envPolls < 3 ? 'provisioning' : 'running',
            active_operation: null,
            workspace_path: '/workspace/app',
          },
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-1', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-1') {
        execPolls++;
        if (execPolls === 1) return json(200, { data: { id: 'exec-1', status: 'queued' } });
        if (execPolls === 2) return json(200, { data: { id: 'exec-1', status: 'running' } });
        return json(200, { data: { id: 'exec-1', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, { outcome: 'ready', url: 'https://8080-p.acme.test/', customUrl: '', urls: '{"8080":"https://8080-p.acme.test/"}', environmentId: 'env-1', error: '' });

  const claimCall = h.calls[0];
  assert.deepEqual(claimCall.body, { name: KEY, sequence: 1001, revision: HEAD_SHA });

  const execCall = h.calls.find(c => c.method === 'POST' && c.path === '/v1/environments/env-1/executions');
  assert.ok(execCall);
  assert.equal(execCall.init.headers['Idempotency-Key'], 'preview-exec-1001-1-7');
  // 2 provisioning polls slept 2s each = 4s elapsed out of 60s -> 56s remaining.
  const expectedScript =
    `export DRIFTVERK_REF='${HEAD_SHA}'\n` +
    `git fetch --depth 1 origin "$DRIFTVERK_REF" && git checkout --detach FETCH_HEAD && ` +
    `{ test "$(git rev-parse HEAD)" = "$DRIFTVERK_REF" || { echo "checked out $(git rev-parse HEAD), expected $DRIFTVERK_REF" >&2; false; }; } && ` +
    `sh -c 'echo '"'"'hello world'"'"' && ./deploy.sh'`;
  assert.equal(buildUpdateCommand(HEAD_SHA, cmd), expectedScript);
  assert.equal(shellLiteral("a'b"), `'a'"'"'b'`);
  assert.deepEqual(execCall.body, {
    command: expectedScript,
    cwd: '/workspace/app',
    timeout_seconds: 56,
    preview_sequence: 1001,
  });

  assert.match(h.writes[0].body, /Commit: 0123456/);
});

test('repo-dir overrides workspace_path for command execution', async () => {
  const h = harness({
    inputOverrides: { command: 'true', repoDir: '/srv/acme' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/default' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-1', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-1') {
        return json(200, { data: { id: 'exec-1', status: 'succeeded', exit_code: 0 } });
      }
    },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  const execCall = h.calls.find(c => c.path === '/v1/environments/env-1/executions');
  assert.equal(execCall.body.cwd, '/srv/acme');
});

test('command nonzero exit fetches paged output tail (last ~10 lines), redacts secrets/URLs, and attaches env details', async () => {
  let envReads = 0;
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    sequence: String(i + 1),
    stream: 'stdout',
    data: b64(`early-line-${i + 1}\n`),
  }));
  const page2 = [
    { sequence: '101', stream: 'stdout', data: b64('tail-1 ok\ntail-2 ok\ntail-3 ok\ntail-4 ok\ntail-5 ok\n') },
    { sequence: '102', stream: 'stderr', data: b64(`tail-6 secret=${API_KEY}\ntail-7 token=${GH_TOKEN}\ntail-8 https://secret.acme.test/x\ntail-9 Bearer mytoken123\ntail-10 boom\n`) },
  ];

  const h = harness({
    inputOverrides: { command: 'exit 2' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        envReads++;
        return json(200, {
          data: {
            id: 'env-1',
            state: 'running',
            workspace_path: '/workspace/app',
            ...(envReads > 1 ? { blocked_reason: 'disk pressure' } : {}),
          },
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-9', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-9') {
        return json(200, { data: { id: 'exec-9', status: 'failed', exit_code: 2 } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-9/output?after=0') {
        return json(200, { data: page1 });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-9/output?after=100') {
        return json(200, { data: page2 });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.environmentId, 'env-1');
  assert.match(result.error, /Preview command failed with exit code 2/);
  assert.match(result.error, /tail-1 ok/);
  assert.match(result.error, /tail-6 secret=\[redacted\]/);
  assert.match(result.error, /tail-7 token=\[redacted\]/);
  assert.match(result.error, /tail-8 \[redacted URL\]/);
  assert.match(result.error, /tail-9 Bearer \[redacted\]/);
  assert.match(result.error, /tail-10 boom/);
  assert.match(result.error, /blocked_reason: disk pressure/);
  assert.ok(!result.error.includes('early-line-1'));
  assert.ok(!result.error.includes('early-line-100'));
  // Never leak raw secrets or URLs in logs, output, or comment.
  for (const text of [result.error, ...h.logs, h.writes[0].body]) {
    assert.ok(!text.includes(API_KEY));
    assert.ok(!text.includes(GH_TOKEN));
    assert.ok(!text.includes('secret.acme.test'));
    assert.ok(!text.includes('mytoken123'));
  }
});

test('execution timed_out fails with timeout error and attaches environment details', async () => {
  const h = harness({
    inputOverrides: { command: 'sleep 999' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app', error_message: 'agent busy' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-2', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-2') {
        return json(200, { data: { id: 'exec-2', status: 'timed_out', exit_code: null } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.equal(result.environmentId, 'env-1');
  assert.match(result.error, /Preview command timed out/);
  assert.match(result.error, /error_message: agent busy/);
});

test('execution_active 409 is retried within timeout and succeeds', async () => {
  let execPosts = 0;
  const h = harness({
    timeoutMs: 30_000,
    inputOverrides: { command: 'npm run migrate' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        execPosts++;
        if (execPosts < 3) return json(409, { error: { code: 'execution_active', message: 'busy' } });
        return json(201, { data: { id: 'exec-3', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-3') {
        return json(200, { data: { id: 'exec-3', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(execPosts, 3);
  const postCalls = h.calls.filter(c => c.path === '/v1/environments/env-1/executions');
  assert.equal(postCalls[0].body.timeout_seconds, 30);
  assert.equal(postCalls[1].body.timeout_seconds, 28);
  assert.equal(postCalls[2].body.timeout_seconds, 26);
  assert.equal(postCalls[0].init.headers['Idempotency-Key'], postCalls[2].init.headers['Idempotency-Key']);
});

test('409 preview_superseded on claim logs a notice, sets superseded outcome, and leaves comment unchanged', async () => {
  const h = harness({
    inputOverrides: { command: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(409, { error: { code: 'preview_superseded', message: 'Newer run claimed preview' } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, { outcome: 'superseded', url: '', customUrl: '', urls: '', environmentId: '', error: '' });
  assert.equal(h.writes.length, 0);
  assert.ok(h.notices.some(line => /superseded/i.test(line)));
});

test('cancelled execution caused by a newer sequence reports superseded without changing comment', async () => {
  let envCalls = 0;
  const h = harness({
    runId: 1001,
    inputOverrides: { command: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        envCalls++;
        return json(200, {
          data: {
            id: 'env-1',
            state: 'running',
            workspace_path: '/workspace/app',
            preview_sequence: envCalls === 1 ? 1001 : 1002,
          },
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-4', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-4') {
        return json(200, { data: { id: 'exec-4', status: 'cancelled' } });
      }
    },
  });

  const result = await h.go();
  assert.deepEqual(result, { outcome: 'superseded', url: '', customUrl: '', urls: '', environmentId: 'env-1', error: '' });
  assert.equal(h.writes.length, 0);
  assert.ok(h.notices.some(line => /superseded/i.test(line)));
});

test('invalid repo-dir and missing workspace_path fail clearly', async () => {
  const badDir = harness({
    inputOverrides: { command: 'true', repoDir: 'relative/dir' },
  });
  const res1 = await badDir.go();
  assert.equal(res1.outcome, 'failed');
  assert.match(res1.error, /repo-dir must be an absolute path starting with \//);
  assert.equal(badDir.calls.length, 0);

  const missingWs = harness({
    inputOverrides: { command: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', blocked_reason: 'no repo cloned' } });
      }
    },
  });
  const res2 = await missingWs.go();
  assert.equal(res2.outcome, 'failed');
  assert.equal(res2.environmentId, 'env-1');
  assert.match(res2.error, /workspace_path/);
  assert.match(res2.error, /blocked_reason: no repo cloned/);
});

test('command exceeding 8000 characters fails clearly without calling Driftverk', async () => {
  const h = harness({
    inputOverrides: { command: 'x'.repeat(8000) },
  });
  const result = await h.go();
  assert.equal(result.outcome, 'failed');
  assert.match(result.error, /8000 character limit/);
  assert.equal(h.calls.length, 0);
});

test('error details are attached on HTTP error after claim during wait and during execution', async () => {
  // 1) HTTP 500 during wait poll -> best-effort GET succeeds and attaches details.
  let waitGets = 0;
  const hWait = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        waitGets++;
        if (waitGets === 1) return json(500, { error: { code: 'internal', message: 'db blip' } });
        return json(200, { data: { id: 'env-1', state: 'degraded', error_message: 'container crashed', blocked_reason: 'node_offline' } });
      }
    },
  });
  const resWait = await hWait.go();
  assert.equal(resWait.outcome, 'failed');
  assert.equal(resWait.environmentId, 'env-1');
  assert.match(resWait.error, /Reading environment failed with HTTP 500/);
  assert.match(resWait.error, /error_message: container crashed/);
  assert.match(resWait.error, /blocked_reason: node_offline/);

  // 2) HTTP 502 on POST /executions -> best-effort GET attaches details.
  let execEnvGets = 0;
  const hExec = harness({
    inputOverrides: { command: 'true' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        execEnvGets++;
        if (execEnvGets === 1) return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app' } });
        return json(200, { data: { id: 'env-1', state: 'degraded', last_failed_operation: { operation: 'exec', error_message: 'agent disconnected' } } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(502, { error: { code: 'bad_gateway', message: 'upstream error' } });
      }
    },
  });
  const resExec = await hExec.go();
  assert.equal(resExec.outcome, 'failed');
  assert.equal(resExec.environmentId, 'env-1');
  assert.match(resExec.error, /Starting preview command failed with HTTP 502/);
  assert.match(resExec.error, /last_failed_operation: exec: agent disconnected/);
});

test('claim 5xx does best-effort environment lookup and attaches details without throwing on lookup failure', async () => {
  const hFound = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(500, { error: { code: 'internal', message: 'claim exploded' } });
      }
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, { data: [{ id: 'env-77', preview_claim_key: KEY, preview_template_id: SETUP, state: 'failed' }] });
      }
      if (call.method === 'GET' && call.path === '/v1/environments/env-77') {
        return json(200, { data: { id: 'env-77', state: 'failed', error_message: 'out of memory', blocked_reason: 'host full' } });
      }
    },
  });
  const resFound = await hFound.go();
  assert.equal(resFound.outcome, 'failed');
  assert.equal(resFound.environmentId, 'env-77');
  assert.match(resFound.error, /Claiming preview failed with HTTP 500/);
  assert.match(resFound.error, /error_message: out of memory/);
  assert.match(resFound.error, /blocked_reason: host full/);

  // Lookup failure must not throw and warning must be redacted.
  const hLookupFail = harness({
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(503, { error: { code: 'unavailable', message: 'try later' } });
      }
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(500, { error: { code: 'internal', message: `secret ${API_KEY} https://internal.acme.test` } });
      }
    },
  });
  const resFail = await hLookupFail.go();
  assert.equal(resFail.outcome, 'failed');
  assert.match(resFail.error, /Claiming preview failed with HTTP 503/);
  assert.ok(hLookupFail.warnings.some(w => w.includes('[redacted]') && w.includes('[redacted URL]')));
  assert.ok(hLookupFail.warnings.every(w => !w.includes(API_KEY) && !w.includes('internal.acme.test')));
});

test('comment upsert matches first line exactly and does not match longer prefix marker', async () => {
  const hPrefix = harness({
    comments: [
      { id: 10, body: '<!-- driftverk-preview-other -->\nshould not match' },
      { id: 11, body: 'body line 1\n<!-- driftverk-preview -->\nnot on line 1' },
    ],
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  await hPrefix.go();
  assert.equal(hPrefix.writes.length, 1);
  assert.equal(hPrefix.writes[0].type, 'create');

  const hExact = harness({
    comments: [
      { id: 10, body: '<!-- driftverk-preview-other -->\nshould not match' },
      { id: 12, body: '<!-- driftverk-preview -->  \r\nold body' },
    ],
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  await hExact.go();
  assert.equal(hExact.writes.length, 1);
  assert.equal(hExact.writes[0].type, 'update');
  assert.equal(hExact.writes[0].comment_id, 12);
});

test('custom comment-marker, comment-template placeholders, and comment=false work as specified', async () => {
  const customMarker = '<!-- acme-preview-v2 -->';
  const template = 'Status: {status}\nMain: {url}\nLinks:\n{links}\nError: {error}\nRun: {run-url}\nSHA: {sha}';

  const h = harness({
    comments: [
      { id: 20, body: `${MARKER}\ndefault comment` },
      { id: 21, body: `${customMarker}\nold custom` },
    ],
    inputOverrides: {
      commentMarker: customMarker,
      commentTemplate: template,
      portLabels: '8080=Web,4000=API',
    },
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-1',
            source: 'pool',
            preview_url: 'https://8080-p.acme.test/',
            preview_urls: { 8080: 'https://8080-p.acme.test/', 4000: 'https://4000-p.acme.test/' },
          },
        });
      }
      return json(200, { data: { id: 'env-1', state: 'running' } });
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].type, 'update');
  assert.equal(h.writes[0].comment_id, 21);
  assert.equal(
    h.writes[0].body,
    `${customMarker}\nStatus: ready\nMain: https://8080-p.acme.test/\nLinks:\n- Web: <https://8080-p.acme.test/>\n- API: <https://4000-p.acme.test/>\nRun: https://github.com/acme/app/actions/runs/1001\nSHA: ${HEAD_SHA}`,
  );

  // Placeholders in error values must not be recursively expanded.
  const nonRecursive = commentBody(
    { outcome: 'failed', url: 'https://p.acme.test/', error: 'literal {url} token' },
    'https://github.com/acme/app/actions/runs/1',
    { template: 'err={error} url={url}' },
  );
  assert.equal(nonRecursive, `${MARKER}\nerr=literal {url} token url=https://p.acme.test/`);

  // comment: false skips commenting entirely.
  const hNoComment = harness({
    inputOverrides: { comment: false },
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  const resNoComment = await hNoComment.go();
  assert.equal(resNoComment.outcome, 'ready');
  assert.equal(hNoComment.writes.length, 0);
});

test('multiple port links apply port-labels, fall back to port number, and filter private and unsafe URLs', async () => {
  const h = harness({
    inputOverrides: { portLabels: '8080=Web,4000=API' },
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-1',
            source: 'pool',
            preview_url: null,
            preview_urls: {
              4000: 'https://4000-pub.acme.test/',
              5432: 'https://5432-priv.acme.test/',
              9000: 'http://insecure.acme.test/',
            },
          },
        });
      }
      return json(200, {
        data: {
          id: 'env-1',
          state: 'running',
          preview_port: 8080,
          public_ports: [4000, 8080, 9001],
          preview_urls: [
            { port: 4000, url: 'https://4000-pub.acme.test/' },
            { port: 5432, url: 'https://5432-priv.acme.test/' },
            { port: 8080, url: 'https://8080-pub.acme.test/' },
            { port: 9001, url: 'https://9001-pub.acme.test/' },
          ],
        },
      });
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.equal(result.url, 'https://8080-pub.acme.test/');
  const body = h.writes[0].body;
  assert.match(body, /Preview: https:\/\/8080-pub\.acme\.test\//);
  assert.match(body, /- Web: <https:\/\/8080-pub\.acme\.test\/>\n- API: <https:\/\/4000-pub\.acme\.test\/>\n- 9001: <https:\/\/9001-pub\.acme\.test\/>/);
  assert.ok(!body.includes('5432-priv.acme.test'));
  assert.ok(!body.includes('insecure.acme.test'));

  assert.deepEqual([...parsePortLabels('8080=Web, 4000=API')], [[8080, 'Web'], [4000, 'API']]);
  assert.throws(() => parsePortLabels('bad-entry'));
});

test('skip-if-missing-key skips without calling Driftverk or GitHub when true, and fails clearly when false', async () => {
  const hSkip = harness({
    inputOverrides: { apiKey: '   ', skipIfMissingKey: true },
  });
  const resSkip = await hSkip.go();
  assert.deepEqual(resSkip, { outcome: 'skipped', url: '', customUrl: '', urls: '', environmentId: '', error: '' });
  assert.equal(hSkip.calls.length, 0);
  assert.equal(hSkip.writes.length, 0);
  assert.equal(hSkip.getPullsGetCalls(), 0);
  assert.ok(hSkip.notices.some(n => /api-key/i.test(n)));

  const hFail = harness({
    inputOverrides: { apiKey: '   ', skipIfMissingKey: false },
  });
  const resFail = await hFail.go();
  assert.equal(resFail.outcome, 'failed');
  assert.match(resFail.error, /api-key/);
  assert.equal(hFail.calls.length, 0);
  assert.equal(hFail.writes.length, 0);
  assert.equal(hFail.getPullsGetCalls(), 0);

  assert.equal(parseBoolean('true', false), true);
  assert.equal(parseBoolean('false', true), false);
  assert.equal(parseBoolean('', true), true);
  assert.throws(() => parseBoolean('yes', false));
});

test('fork pull requests skip with status skipped and log a notice', async () => {
  const h = harness({ fork: true });
  const result = await h.go();
  assert.deepEqual(result, { outcome: 'skipped', url: '', customUrl: '', urls: '', environmentId: '', error: '' });
  assert.equal(h.calls.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.getPullsGetCalls(), 0);
  assert.ok(h.notices.some(n => /fork/i.test(n)));
});

test('execution output_limit, lost, non-superseded cancelled, and HTTP error on poll all fail with env details', async () => {
  for (const [execStatus, expectedPattern] of [
    ['output_limit', /exceeded output limit/],
    ['lost', /was lost/],
    ['cancelled', /was cancelled/],
  ]) {
    const h = harness({
      inputOverrides: { command: 'run' },
      handler: call => {
        if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
        if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
          return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app', preview_sequence: 1001, error_message: `detail-${execStatus}` } });
        }
        if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
          return json(201, { data: { id: 'exec-x', status: 'queued' } });
        }
        if (call.method === 'GET' && call.path === '/v1/executions/exec-x') {
          return json(200, { data: { id: 'exec-x', status: execStatus, exit_code: null } });
        }
        if (call.method === 'GET' && call.path === '/v1/executions/exec-x/output?after=0') {
          return json(200, { data: [{ sequence: '1', stream: 'stderr', data: b64('too much output\n') }] });
        }
      },
    });
    const res = await h.go();
    assert.equal(res.outcome, 'failed');
    assert.equal(res.environmentId, 'env-1');
    assert.match(res.error, expectedPattern);
    assert.match(res.error, new RegExp(`error_message: detail-${execStatus}`));
  }

  // HTTP 500 on GET /v1/executions/{id} attaches environment details.
  const hPollErr = harness({
    inputOverrides: { command: 'run' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app', blocked_reason: 'agent rebooted' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-err', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-err') {
        return json(500, { error: { code: 'internal', message: 'poll failed' } });
      }
    },
  });
  const resPollErr = await hPollErr.go();
  assert.equal(resPollErr.outcome, 'failed');
  assert.match(resPollErr.error, /Reading execution failed with HTTP 500/);
  assert.match(resPollErr.error, /blocked_reason: agent rebooted/);
});

test('409 preview_superseded on execution POST finishes with superseded status and leaves comment unchanged', async () => {
  const h = harness({
    inputOverrides: { command: 'run' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(409, { error: { code: 'preview_superseded', message: 'Superseded by newer claim' } });
      }
    },
  });
  const res = await h.go();
  assert.deepEqual(res, { outcome: 'superseded', url: '', customUrl: '', urls: '', environmentId: 'env-1', error: '' });
  assert.equal(h.writes.length, 0);
  assert.ok(h.notices.some(n => /superseded/i.test(n)));
});
