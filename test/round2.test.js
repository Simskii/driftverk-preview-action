import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/preview.js';
import { MARKER, commentBody, formatPortLinks } from '../src/comment.js';
import { parseArtifactConfig } from '../src/artifact.js';

const API_KEY = 'dvk_live_TESTSECRET';
const GH_TOKEN = 'ghp_TESTSECRET';
const SETUP = 'setup-123';
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';

function json(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function redirect(status, location) {
  return {
    status,
    ok: false,
    headers: new Headers(location === undefined ? {} : { location }),
    text: async () => '',
  };
}

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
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

function mockOctokit({ state = 'open', sha = HEAD_SHA, comments = [], authenticatedLogin, authError } = {}) {
  const writes = [];
  let authCalls = 0;
  const octokit = {
    paginate: async () => comments,
    rest: {
      pulls: { get: async () => ({ data: { state, head: sha ? { sha } : undefined } }) },
      users: {
        getAuthenticated: async () => {
          authCalls++;
          if (authError) throw authError;
          return { data: { login: authenticatedLogin } };
        },
      },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes, getAuthCalls: () => authCalls };
}

function harness({
  handler, prState = 'open', sha = HEAD_SHA, comments = [], authenticatedLogin, authError,
  timeoutMs = 60_000, inputOverrides = {}, runId = 1001,
} = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes, getAuthCalls } = mockOctokit({ state: prState, sha, comments, authenticatedLogin, authError });
  let clock = 0;
  const logs = [];
  const masked = [];
  const log = { info: m => logs.push(m), notice: m => logs.push(m), warning: m => logs.push(m), error: m => logs.push(m) };
  return {
    calls, writes, logs, masked, getAuthCalls,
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
        runId,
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
      setSecret: s => masked.push(s),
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
    preview_urls: { 8080: 'https://8080-p.acme.test/', 4000: 'https://4000-p.acme.test/' },
  },
});

test('artifact-id resolves 302 after claim+wait, masks secret, exports in script (not environment_variables), and redacts on failure', async () => {
  const signedUrl = "https://blob.acme.test/artifacts/555.zip?sig=TOPSECRET'TOKEN&se=2026";
  const h = harness({
    inputOverrides: {
      command: './deploy.sh',
      artifactId: '555',
      artifactName: 'ignored-because-id-wins',
      artifactEnv: 'ACME_BUNDLE_URL',
    },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/555/zip') {
        return redirect(302, signedUrl);
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-1', status: 'queued' } });
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/executions/exec-1') {
        return json(200, { data: { id: 'exec-1', status: 'succeeded', exit_code: 0 } });
      }
    },
  });

  const result = await h.go();
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(h.masked, [signedUrl]);

  // Verify ordering: claim -> env running -> artifact 302 -> execution POST (and no list-artifacts call).
  const paths = h.calls.map(c => `${c.method} ${c.path}`);
  assert.deepEqual(paths, [
    `POST /v1/project-setups/${SETUP}/prepared-preview/claim`,
    'GET /v1/environments/env-1',
    'GET /repos/acme/app/actions/artifacts/555/zip',
    'POST /v1/environments/env-1/executions',
    'GET /v1/executions/exec-1',
  ]);

  const zipCall = h.calls[2];
  assert.equal(zipCall.init.redirect, 'manual');
  assert.equal(zipCall.init.headers.Authorization, `Bearer ${GH_TOKEN}`);
  assert.equal(zipCall.init.headers.Accept, 'application/vnd.github+json');

  const execCall = h.calls[3];
  assert.equal('environment_variables' in execCall.body, false);
  const expectedExport = `export ACME_BUNDLE_URL='https://blob.acme.test/artifacts/555.zip?sig=TOPSECRET'"'"'TOKEN&se=2026' && sh -c './deploy.sh'`;
  assert.ok(execCall.body.command.endsWith(expectedExport));
  assert.ok(h.logs.every(line => !line.includes('TOPSECRET') && !line.includes('blob.acme.test')));

  // Also verify redaction if command fails and outputs the signed URL.
  const hFail = harness({
    inputOverrides: { command: './deploy.sh', artifactId: '555' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/555/zip') {
        return redirect(302, signedUrl);
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-f', status: 'queued' } });
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/executions/exec-f') {
        return json(200, { data: { id: 'exec-f', status: 'failed', exit_code: 1 } });
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/executions/exec-f/output?after=0') {
        return json(200, { data: [{ sequence: '1', stream: 'stderr', data: b64(`curl failed for ${signedUrl}\n`) }] });
      }
    },
  });
  const resFail = await hFail.go();
  assert.equal(resFail.outcome, 'failed');
  assert.equal(hFail.calls.find(c => c.path === '/v1/environments/env-1/executions').body.command.includes('export PREVIEW_CLIENT_ARTIFACT_URL='), true);
  for (const text of [resFail.error, ...hFail.logs, hFail.writes[0].body]) {
    assert.ok(!text.includes('TOPSECRET'));
    assert.ok(!text.includes('blob.acme.test'));
  }
});

test('missing artifact (non-302 / 404 / non-https Location) fails with HTTP status and attaches env details', async () => {
  let envReads = 0;
  const h404 = harness({
    inputOverrides: { command: './deploy.sh', artifactId: '999' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        envReads++;
        return json(200, {
          data: {
            id: 'env-1',
            state: 'running',
            workspace_path: '/workspace/app',
            ...(envReads > 1 ? { blocked_reason: 'post-claim detail' } : {}),
          },
        });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/999/zip') {
        return json(404, { message: 'Not Found' });
      }
    },
  });
  const res404 = await h404.go();
  assert.equal(res404.outcome, 'failed');
  assert.equal(res404.environmentId, 'env-1');
  assert.match(res404.error, /Artifact download URL unavailable: HTTP 404/);
  assert.match(res404.error, /blocked_reason: post-claim detail/);

  const hInsecure = harness({
    inputOverrides: { command: './deploy.sh', artifactId: '999' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/workspace/app' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/999/zip') {
        return redirect(302, 'http://insecure.acme.test/art.zip');
      }
    },
  });
  const resInsecure = await hInsecure.go();
  assert.equal(resInsecure.outcome, 'failed');
  assert.match(resInsecure.error, /Artifact download URL unavailable: HTTP 302/);
});

test('artifact-name paginates current workflow run artifacts, picks newest exact match, and fails clearly when absent', async () => {
  const page1Items = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    name: i === 10 ? 'acme-client' : `other-${i}`,
    created_at: '2026-12-03T08:00:00Z',
  }));
  const page2Items = [
    { id: 201, name: 'acme-client-extra', created_at: '2026-12-03T10:00:00Z' },
    { id: 202, name: 'acme-client', created_at: '2026-12-03T09:30:00Z' },
  ];

  const h = harness({
    runId: 7777,
    inputOverrides: { command: './deploy.sh', artifactName: 'acme-client' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/runs/7777/artifacts?per_page=100&page=1') {
        return json(200, { total_count: 102, artifacts: page1Items });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/runs/7777/artifacts?per_page=100&page=2') {
        return json(200, { total_count: 102, artifacts: page2Items });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/artifacts/202/zip') {
        return redirect(302, 'https://blob.acme.test/artifacts/202.zip');
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-2', status: 'queued' } });
      }
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/executions/exec-2') {
        return json(200, { data: { id: 'exec-2', status: 'succeeded', exit_code: 0 } });
      }
    },
  });
  const res = await h.go();
  assert.equal(res.outcome, 'ready');
  assert.ok(h.calls.some(c => c.path === '/repos/acme/app/actions/artifacts/202/zip'));

  const hMissing = harness({
    runId: 7777,
    inputOverrides: { command: './deploy.sh', artifactName: 'missing-client' },
    handler: call => {
      if (call.origin === 'https://api.acme.test' && call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.origin === 'https://api.acme.test' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app', error_message: 'env info' } });
      }
      if (call.origin === 'https://api.github.test' && call.path === '/repos/acme/app/actions/runs/7777/artifacts?per_page=100&page=1') {
        return json(200, { total_count: 0, artifacts: [] });
      }
    },
  });
  const resMissing = await hMissing.go();
  assert.equal(resMissing.outcome, 'failed');
  assert.match(resMissing.error, /Artifact "missing-client" not found in this workflow run/);
  assert.match(resMissing.error, /error_message: env info/);

  // Artifact inputs without command fail before calling Driftverk.
  const hNoCmd = harness({ inputOverrides: { artifactId: '555' } });
  const resNoCmd = await hNoCmd.go();
  assert.equal(resNoCmd.outcome, 'failed');
  assert.match(resNoCmd.error, /require the command input/);
  assert.equal(hNoCmd.calls.length, 0);

  assert.throws(() => parseArtifactConfig({ artifactId: 'abc' }));
  assert.throws(() => parseArtifactConfig({ artifactId: '1', artifactEnv: '1BAD' }));
  assert.equal(parseArtifactConfig({}), null);
});

test('comment-marker-prefix with {sha} expansion matches bot or token owner, ignores other authors and unrelated markers', async () => {
  // 1) Prefix match authored by github-actions[bot] updates even when getAuthenticated fails (e.g. GITHUB_TOKEN).
  const hBot = harness({
    authError: new Error('403 Resource not accessible by integration'),
    comments: [
      { id: 1, user: { login: 'other-user' }, body: '<!-- driftverk-preview sha=aaaa -->\nspoofed' },
      { id: 2, user: { login: 'github-actions[bot]' }, body: '<!-- driftverk-preview-other sha=bbbb -->\nunrelated' },
      { id: 3, user: { login: 'github-actions[bot]' }, body: '<!-- driftverk-preview sha=oldsha -->\nprevious' },
    ],
    inputOverrides: {
      commentMarker: '<!-- driftverk-preview sha={sha} -->',
      commentMarkerPrefix: '<!-- driftverk-preview ',
    },
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  await hBot.go();
  assert.equal(hBot.writes.length, 1);
  assert.equal(hBot.writes[0].type, 'update');
  assert.equal(hBot.writes[0].comment_id, 3);
  assert.ok(hBot.writes[0].body.startsWith(`<!-- driftverk-preview sha=${HEAD_SHA} -->\n`));
  assert.equal(hBot.getAuthCalls(), 1);

  // 2) Prefix match authored by token owner updates; other author is skipped.
  const hOwner = harness({
    authenticatedLogin: 'acme-release-bot',
    comments: [
      { id: 10, user: { login: 'stranger' }, body: '<!-- driftverk-preview sha=old -->\nnot ours' },
      { id: 11, user: { login: 'acme-release-bot' }, body: '<!-- driftverk-preview sha=old -->\nours' },
    ],
    inputOverrides: {
      commentMarker: '<!-- driftverk-preview sha={sha} -->',
      commentMarkerPrefix: '<!-- driftverk-preview ',
    },
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  await hOwner.go();
  assert.equal(hOwner.writes.length, 1);
  assert.equal(hOwner.writes[0].type, 'update');
  assert.equal(hOwner.writes[0].comment_id, 11);
  assert.equal(hOwner.getAuthCalls(), 1);

  // 3) Only another user's comment matches prefix -> creates a new comment instead of editing theirs.
  const hStrangerOnly = harness({
    authenticatedLogin: 'acme-release-bot',
    comments: [
      { id: 20, user: { login: 'stranger' }, body: '<!-- driftverk-preview sha=old -->\nnot ours' },
    ],
    inputOverrides: {
      commentMarker: '<!-- driftverk-preview sha={sha} -->',
      commentMarkerPrefix: '<!-- driftverk-preview ',
    },
    handler: call => call.method === 'POST' ? claimOk : json(200, { data: { id: 'env-1', state: 'running' } }),
  });
  await hStrangerOnly.go();
  assert.equal(hStrangerOnly.writes.length, 1);
  assert.equal(hStrangerOnly.writes[0].type, 'create');
});

test('formatPortLinks uses - Label: <url> format in port-labels order and omits links when status is not ready', async () => {
  const links = [
    { port: 4000, url: 'https://4000-p.acme.test/' },
    { port: 8080, url: 'https://8080-p.acme.test/' },
    { port: 9000, url: 'https://9000-p.acme.test/' },
  ];
  assert.equal(
    formatPortLinks(links, '8080=Client,4000=API'),
    '- Client: <https://8080-p.acme.test/>\n- API: <https://4000-p.acme.test/>\n- 9000: <https://9000-p.acme.test/>',
  );

  const readyBody = commentBody(
    { outcome: 'ready', url: 'https://8080-p.acme.test/', error: '' },
    'https://github.com/acme/app/actions/runs/1',
    { links, portLabels: '8080=Client' },
  );
  assert.match(readyBody, /- Client: <https:\/\/8080-p\.acme\.test\/>/);

  // Non-ready outcomes must never emit port links, even when links are passed.
  for (const outcome of ['failed', 'deleted', 'absent', 'skipped', 'superseded']) {
    const body = commentBody(
      { outcome, url: '', error: outcome === 'failed' ? 'boom' : '' },
      'https://github.com/acme/app/actions/runs/1',
      { links, portLabels: '8080=Client', template: 'Status: {status}\nLinks:{links}\nError: {error}' },
    );
    assert.ok(!body.includes('8080-p.acme.test'), `expected no links for ${outcome}`);
    assert.ok(!body.includes('Client:'), `expected no labels for ${outcome}`);
  }

  // End-to-end: claim succeeded (with links) then command failed -> comment has no port links.
  const hFailAfterClaim = harness({
    inputOverrides: {
      command: 'exit 1',
      portLabels: '8080=Client,4000=API',
      commentTemplate: 'Status: {status}\n{links}\nError: {error}',
    },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) return claimOk;
      if (call.method === 'GET' && call.path === '/v1/environments/env-1') {
        return json(200, { data: { id: 'env-1', state: 'running', workspace_path: '/app' } });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-1/executions') {
        return json(201, { data: { id: 'exec-z', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-z') {
        return json(200, { data: { id: 'exec-z', status: 'failed', exit_code: 1 } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-z/output?after=0') {
        return json(200, { data: [] });
      }
    },
  });
  const res = await hFailAfterClaim.go();
  assert.equal(res.outcome, 'failed');
  assert.ok(!hFailAfterClaim.writes[0].body.includes('8080-p.acme.test'));
  assert.ok(!hFailAfterClaim.writes[0].body.includes('Client:'));
});

test('comment-template drops lines with empty {url} or {error} while keeping other lines', () => {
  const template = 'Status: {status}\nPreview: {url}\nError: {error}\nRun: {run-url}\nCommit: {sha}';

  // Ready with URL, no error -> drops Error line.
  assert.equal(
    commentBody(
      { outcome: 'ready', url: 'https://p.acme.test/', error: '' },
      'https://github.com/acme/app/actions/runs/1',
      { template, sha: HEAD_SHA },
    ),
    `${MARKER}\nStatus: ready\nPreview: https://p.acme.test/\nRun: https://github.com/acme/app/actions/runs/1\nCommit: ${HEAD_SHA}`,
  );

  // Ready with NO URL, no error -> drops both Preview and Error lines.
  assert.equal(
    commentBody(
      { outcome: 'ready', url: '', error: '' },
      'https://github.com/acme/app/actions/runs/1',
      { template, sha: HEAD_SHA },
    ),
    `${MARKER}\nStatus: ready\nRun: https://github.com/acme/app/actions/runs/1\nCommit: ${HEAD_SHA}`,
  );

  // Failed with error, no URL -> drops Preview line, keeps Error line.
  assert.equal(
    commentBody(
      { outcome: 'failed', url: '', error: 'deploy failed' },
      'https://github.com/acme/app/actions/runs/1',
      { template, sha: HEAD_SHA },
    ),
    `${MARKER}\nStatus: failed\nError: deploy failed\nRun: https://github.com/acme/app/actions/runs/1\nCommit: ${HEAD_SHA}`,
  );
});
