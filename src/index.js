import * as core from '@actions/core';
import * as github from '@actions/github';
import { run, parseTimeoutMinutes, parseBoolean } from './preview.js';
import { redact } from './redact.js';

async function main() {
  const apiKey = core.getInput('api-key');
  const githubToken = core.getInput('github-token');
  const secrets = [apiKey, githubToken];
  for (const secret of secrets) if (secret) core.setSecret(secret);
  let result;
  try {
    const skipIfMissingKey = parseBoolean(core.getInput('skip-if-missing-key'), false);
    if (skipIfMissingKey && !apiKey.trim()) {
      core.notice('Skipping Driftverk preview because api-key is not set');
      result = { outcome: 'skipped', url: '', customUrl: '', urls: '', environmentId: '', error: '' };
    } else {
      if (!apiKey.trim()) throw new Error('Input required and not supplied: api-key');
      const inputs = {
        apiKey,
        githubToken,
        projectSetup: core.getInput('project-setup'),
        apiUrl: core.getInput('api-url') || 'https://app.driftverk.com',
        timeoutMs: parseTimeoutMinutes(core.getInput('timeout') || '12') * 60_000,
        key: core.getInput('key'),
        keys: core.getInput('keys'),
        alias: core.getInput('alias'),
        cpu: core.getInput('cpu'),
        memory: core.getInput('memory'),
        persistent: core.getInput('persistent'),
        public: core.getInput('public'),
        ref: core.getInput('ref'),
        operation: core.getInput('operation'),
        command: core.getInput('command'),
        repoDir: core.getInput('repo-dir'),
        artifactId: core.getInput('artifact-id'),
        artifactName: core.getInput('artifact-name'),
        artifactEnv: core.getInput('artifact-env'),
        comment: parseBoolean(core.getInput('comment'), true),
        commentMarker: core.getInput('comment-marker'),
        commentMarkerPrefix: core.getInput('comment-marker-prefix', { trimWhitespace: false }),
        commentTemplate: core.getInput('comment-template'),
        portLabels: core.getInput('port-labels'),
        skipIfMissingKey,
      };
      const context = github.context;
      if (!context.runAttempt) context.runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1);
      if (!context.runId && process.env.GITHUB_RUN_ID) context.runId = Number(process.env.GITHUB_RUN_ID);
      if (!context.apiUrl && process.env.GITHUB_API_URL) context.apiUrl = process.env.GITHUB_API_URL;
      if (!context.repositoryId && process.env.GITHUB_REPOSITORY_ID && /^[0-9]+$/.test(process.env.GITHUB_REPOSITORY_ID.trim())) {
        context.repositoryId = Number(process.env.GITHUB_REPOSITORY_ID.trim());
      }
      result = await run({
        inputs,
        context,
        octokit: githubToken ? github.getOctokit(githubToken) : null,
        fetch: globalThis.fetch,
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        now: () => Date.now(),
        log: { info: core.info, notice: core.notice, warning: core.warning, error: core.error },
        setSecret: core.setSecret,
      });
    }
  } catch (error) {
    result = { outcome: 'failed', url: '', customUrl: '', urls: '', environmentId: '', error: redact(error?.message ?? error, secrets) };
  }

  core.setOutput('url', result.url);
  core.setOutput('custom-url', result.customUrl ?? '');
  core.setOutput('urls', result.urls);
  core.setOutput('environment-id', result.environmentId);
  core.setOutput('error', result.error);
  core.setOutput('status', result.outcome);
  core.setOutput('renewed', result.renewed === undefined ? '' : String(result.renewed));
  core.setOutput('skipped', result.skipped === undefined ? '' : String(result.skipped));
  core.setOutput('failed', result.failed === undefined ? '' : String(result.failed));
  core.setOutput('keep-alive-summary', result.keepAliveSummary ?? '');
  if (result.outcome === 'failed') core.setFailed(result.error);
  else {
    if (result.customUrl) core.info(`Custom preview URL: ${result.customUrl}`);
    if (result.url) core.info(`Preview URL: ${result.url}`);
  }
}

main();
