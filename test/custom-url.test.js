import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/preview.js';
import { environmentPublicUrl } from '../src/driftverk.js';
import { MARKER, commentBody } from '../src/comment.js';

const API_KEY = 'dvk_live_CUSTOMURLSECRET';
const GH_TOKEN = 'ghp_CUSTOMURLSECRET';
const SETUP = 'setup-custom';
const HEAD_SHA = '1111111111111111111111111111111111111111';

function json(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  };
}

function mockFetch(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const call = {
      method: init.method,
      path: u.pathname + u.search,
      init,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const response = handler(call, calls);
    if (!response) throw new Error(`Unexpected request ${call.method} ${call.path}`);
    return response;
  };
  return { fetch, calls };
}

function mockOctokit({ state = 'open', headSha = HEAD_SHA, comments = [] } = {}) {
  const writes = [];
  const octokit = {
    paginate: async () => comments,
    rest: {
      pulls: {
        get: async () => ({ data: { state, head: { sha: headSha } } }),
      },
      issues: {
        listComments: () => {},
        createComment: async args => { writes.push({ type: 'create', ...args }); },
        updateComment: async args => { writes.push({ type: 'update', ...args }); },
      },
    },
  };
  return { octokit, writes };
}

function prContext({ fork = false } = {}) {
  return {
    repo: { owner: 'acme', repo: 'web' },
    runId: 5001,
    runAttempt: 1,
    serverUrl: 'https://github.com',
    payload: {
      repository: { id: 42 },
      pull_request: {
        number: 7,
        head: {
          sha: HEAD_SHA,
          repo: { full_name: fork ? 'external/web' : 'acme/web' },
        },
      },
    },
  };
}

function harness({ handler, inputOverrides = {}, context = prContext(), prState = 'open' } = {}) {
  const { fetch, calls } = mockFetch(handler ?? (() => undefined));
  const { octokit, writes } = mockOctokit({ state: prState });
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
    logs,
    go: () => run({
      inputs: {
        apiKey: API_KEY,
        githubToken: GH_TOKEN,
        projectSetup: SETUP,
        apiUrl: 'https://api.acme.test',
        timeoutMs: 60_000,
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

test('environmentPublicUrl prefers safe env.preview_url and falls back to preview_urls + public_ports', () => {
  // Portless env.preview_url wins over port-prefixed preview_urls.
  assert.equal(
    environmentPublicUrl({
      preview_url: 'https://env-1.acme.test/',
      preview_default_port: 8080,
      public_ports: [4000, 8080],
      preview_urls: [
        { port: 4000, url: 'https://4000-env-1.acme.test/' },
        { port: 8080, url: 'https://8080-env-1.acme.test/' },
      ],
    }),
    'https://env-1.acme.test/',
  );

  // Safe env.preview_url works even when preview_urls is omitted.
  assert.equal(
    environmentPublicUrl({ preview_url: 'https://env-1.acme.test/' }),
    'https://env-1.acme.test/',
  );

  // Unsafe env.preview_url is ignored and falls back to preview_urls filtered by public_ports.
  assert.equal(
    environmentPublicUrl({
      preview_url: 'http://insecure.acme.test/',
      preview_default_port: 8080,
      public_ports: [4000, 8080],
      preview_urls: [
        { port: 4000, url: 'https://4000-env-1.acme.test/' },
        { port: 8080, url: 'https://8080-env-1.acme.test/' },
      ],
    }),
    'https://8080-env-1.acme.test/',
  );

  // Credentials in env.preview_url are rejected and fall back to preview_port.
  assert.equal(
    environmentPublicUrl({
      preview_url: 'https://user:pass@env-1.acme.test/',
      preview_port: 4000,
      public_ports: [4000, 8080],
      preview_urls: [
        { port: 4000, url: 'https://4000-env-1.acme.test/' },
        { port: 8080, url: 'https://8080-env-1.acme.test/' },
      ],
    }),
    'https://4000-env-1.acme.test/',
  );

  // Null env.preview_url with no public ports returns empty string.
  assert.equal(
    environmentPublicUrl({
      preview_url: null,
      preview_default_port: 3000,
      public_ports: [],
      preview_urls: [{ port: 3000, url: 'https://3000-priv.acme.test/' }],
    }),
    '',
  );
});

test('claim returns portless url and custom-url, and PR comment shows custom URL first then platform URL', async () => {
  const h = harness({
    inputOverrides: { portLabels: '8080=Web,4000=API' },
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-1',
            source: 'pool',
            preview_url: 'https://env-1.acme.test/',
            custom_preview_url: 'https://env-1.preview.example.com/',
            preview_default_port: 8080,
            preview_urls: {
              4000: 'https://4000-env-1.acme.test/',
              8080: 'https://8080-env-1.acme.test/',
            },
          },
        });
      }
      return json(200, {
        data: {
          id: 'env-1',
          state: 'running',
          active_operation: null,
          preview_url: 'https://env-1.acme.test/',
          custom_preview_url: 'https://env-1.preview.example.com/',
          preview_default_port: 8080,
          public_ports: [4000, 8080],
          preview_urls: [
            { port: 4000, url: 'https://4000-env-1.acme.test/' },
            { port: 8080, url: 'https://8080-env-1.acme.test/' },
          ],
        },
      });
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'ready',
    url: 'https://env-1.acme.test/',
    customUrl: 'https://env-1.preview.example.com/',
    urls: JSON.stringify({
      4000: 'https://4000-env-1.acme.test/',
      8080: 'https://8080-env-1.acme.test/',
    }),
    environmentId: 'env-1',
    error: '',
  });

  assert.equal(h.writes.length, 1);
  assert.equal(
    h.writes[0].body,
    [
      MARKER,
      '**Driftverk preview:** ready',
      '',
      'Preview: https://env-1.preview.example.com/',
      'Platform URL: https://env-1.acme.test/',
      '- Web: <https://8080-env-1.acme.test/>',
      '- API: <https://4000-env-1.acme.test/>',
      '',
      `Commit: ${HEAD_SHA.slice(0, 7)}`,
    ].join('\n'),
  );
});

test('GET environment fallback populates portless url and custom-url when claim omits them', async () => {
  const h = harness({
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-2',
            source: 'pool',
            preview_url: null,
            custom_preview_url: null,
            preview_urls: {},
          },
        });
      }
      return json(200, {
        data: {
          id: 'env-2',
          state: 'running',
          active_operation: null,
          preview_url: 'https://env-2.acme.test/',
          custom_preview_url: 'https://env-2.preview.example.com/',
          preview_default_port: 8080,
          public_ports: [8080],
          preview_urls: [{ port: 8080, url: 'https://8080-env-2.acme.test/' }],
        },
      });
    },
  });

  const result = await h.go();
  assert.deepEqual(result, {
    outcome: 'ready',
    url: 'https://env-2.acme.test/',
    customUrl: 'https://env-2.preview.example.com/',
    urls: '{"8080":"https://8080-env-2.acme.test/"}',
    environmentId: 'env-2',
    error: '',
  });
});

test('unsafe custom_preview_url values are rejected by safeUrl and fall back cleanly', async () => {
  // Unsafe on claim falls back to safe on GET environment.
  const hFallback = harness({
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-3',
            source: 'pool',
            preview_url: 'https://env-3.acme.test/',
            custom_preview_url: 'http://insecure.example.com/',
            preview_urls: { 8080: 'https://8080-env-3.acme.test/' },
          },
        });
      }
      return json(200, {
        data: {
          id: 'env-3',
          state: 'running',
          custom_preview_url: 'https://env-3.preview.example.com/',
        },
      });
    },
  });
  const resFallback = await hFallback.go();
  assert.equal(resFallback.outcome, 'ready');
  assert.equal(resFallback.customUrl, 'https://env-3.preview.example.com/');

  // Unsafe on both claim and GET environment yields empty string.
  const hBothUnsafe = harness({
    handler: call => {
      if (call.method === 'POST') {
        return json(200, {
          data: {
            environment_id: 'env-4',
            source: 'pool',
            preview_url: 'https://env-4.acme.test/',
            custom_preview_url: 'https://user:pw@preview.example.com/',
            preview_urls: { 8080: 'https://8080-env-4.acme.test/' },
          },
        });
      }
      return json(200, {
        data: {
          id: 'env-4',
          state: 'running',
          custom_preview_url: 'https://preview.example.com/<script>',
        },
      });
    },
  });
  const resBothUnsafe = await hBothUnsafe.go();
  assert.equal(resBothUnsafe.outcome, 'ready');
  assert.equal(resBothUnsafe.url, 'https://env-4.acme.test/');
  assert.equal(resBothUnsafe.customUrl, '');
  assert.ok(!hBothUnsafe.writes[0].body.includes('Platform URL:'));
  assert.ok(!hBothUnsafe.writes[0].body.includes('preview.example.com'));
});

test('custom-url is empty on failure after claim, supersede, skip, and cleanup', async () => {
  // Command failure after claim with custom_preview_url must still leave customUrl empty.
  const hFail = harness({
    inputOverrides: { command: 'exit 1' },
    handler: call => {
      if (call.method === 'POST' && call.path.endsWith('/claim')) {
        return json(200, {
          data: {
            environment_id: 'env-fail',
            source: 'pool',
            preview_url: 'https://env-fail.acme.test/',
            custom_preview_url: 'https://env-fail.preview.example.com/',
            preview_urls: { 8080: 'https://8080-env-fail.acme.test/' },
          },
        });
      }
      if (call.method === 'GET' && call.path === '/v1/environments/env-fail') {
        return json(200, {
          data: {
            id: 'env-fail',
            state: 'running',
            workspace_path: '/app',
            custom_preview_url: 'https://env-fail.preview.example.com/',
          },
        });
      }
      if (call.method === 'POST' && call.path === '/v1/environments/env-fail/executions') {
        return json(201, { data: { id: 'exec-1', status: 'queued' } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-1') {
        return json(200, { data: { id: 'exec-1', status: 'failed', exit_code: 1 } });
      }
      if (call.method === 'GET' && call.path === '/v1/executions/exec-1/output?after=0') {
        return json(200, { data: [] });
      }
    },
  });
  const resFail = await hFail.go();
  assert.equal(resFail.outcome, 'failed');
  assert.equal(resFail.url, '');
  assert.equal(resFail.customUrl, '');
  assert.ok(!hFail.writes[0].body.includes('env-fail.preview.example.com'));

  // Superseded on claim.
  const hSup = harness({
    handler: () => json(409, { error: { code: 'preview_superseded', message: 'superseded' } }),
  });
  const resSup = await hSup.go();
  assert.equal(resSup.outcome, 'superseded');
  assert.equal(resSup.customUrl, '');

  // Fork skip.
  const hFork = harness({ context: prContext({ fork: true }) });
  const resFork = await hFork.go();
  assert.equal(resFork.outcome, 'skipped');
  assert.equal(resFork.customUrl, '');

  // Cleanup (deleted).
  const hDown = harness({
    prState: 'closed',
    handler: call => {
      if (call.method === 'GET' && call.path === '/v1/environments') {
        return json(200, {
          data: [{ id: 'env-del', preview_claim_key: 'gh-42-pr-7', preview_template_id: SETUP, state: 'running' }],
        });
      }
      if (call.method === 'DELETE' && call.path === '/v1/environments/env-del') {
        return json(202, { data: {} });
      }
    },
  });
  const resDown = await hDown.go();
  assert.equal(resDown.outcome, 'deleted');
  assert.equal(resDown.customUrl, '');
});

test('commentBody handles customUrl variants and {custom-url} template placeholder', () => {
  // Default comment when customUrl is absent: unchanged format.
  assert.equal(
    commentBody(
      { outcome: 'ready', url: 'https://env-1.acme.test/', customUrl: '', error: '' },
      'https://github.com/acme/web/actions/runs/1',
      { sha: HEAD_SHA },
    ),
    `${MARKER}\n**Driftverk preview:** ready\n\nPreview: https://env-1.acme.test/\n\nCommit: ${HEAD_SHA.slice(0, 7)}`,
  );

  // Default comment when only customUrl is set (no platform url).
  assert.equal(
    commentBody(
      { outcome: 'ready', url: '', customUrl: 'https://env-1.preview.example.com/', error: '' },
      'https://github.com/acme/web/actions/runs/1',
    ),
    `${MARKER}\n**Driftverk preview:** ready\n\nPreview: https://env-1.preview.example.com/`,
  );

  // Default comment when customUrl equals url: no duplicate line.
  assert.equal(
    commentBody(
      { outcome: 'ready', url: 'https://env-1.preview.example.com/', customUrl: 'https://env-1.preview.example.com/', error: '' },
      'https://github.com/acme/web/actions/runs/1',
    ),
    `${MARKER}\n**Driftverk preview:** ready\n\nPreview: https://env-1.preview.example.com/`,
  );

  // Template with {custom-url} present.
  const template = 'Status: {status}\nCustom: {custom-url}\nPlatform: {url}\nError: {error}';
  assert.equal(
    commentBody(
      {
        outcome: 'ready',
        url: 'https://env-1.acme.test/',
        customUrl: 'https://env-1.preview.example.com/',
        error: '',
      },
      'https://github.com/acme/web/actions/runs/1',
      { template },
    ),
    `${MARKER}\nStatus: ready\nCustom: https://env-1.preview.example.com/\nPlatform: https://env-1.acme.test/`,
  );

  // Template with empty {custom-url} drops the {custom-url} line while keeping {url}.
  assert.equal(
    commentBody(
      { outcome: 'ready', url: 'https://env-1.acme.test/', customUrl: '', error: '' },
      'https://github.com/acme/web/actions/runs/1',
      { template },
    ),
    `${MARKER}\nStatus: ready\nPlatform: https://env-1.acme.test/`,
  );

  // Non-recursive expansion: literal {custom-url} inside error is preserved.
  assert.equal(
    commentBody(
      {
        outcome: 'failed',
        url: 'https://env-1.acme.test/',
        customUrl: 'https://env-1.preview.example.com/',
        error: 'literal {custom-url} token',
      },
      'https://github.com/acme/web/actions/runs/1',
      { template: 'err={error} custom={custom-url}' },
    ),
    `${MARKER}\nerr=literal {custom-url} token custom=https://env-1.preview.example.com/`,
  );
});
