import * as core from '@actions/core';
import * as github from '@actions/github';
import { run, parseTimeoutMinutes } from './preview.js';
import { redact } from './redact.js';

async function main() {
  const apiKey = core.getInput('api-key');
  const githubToken = core.getInput('github-token');
  const secrets = [apiKey, githubToken];
  for (const secret of secrets) if (secret) core.setSecret(secret);
  let result;
  try {
    if (!apiKey) throw new Error('Input required and not supplied: api-key');
    const inputs = {
      apiKey,
      githubToken,
      projectSetup: core.getInput('project-setup', { required: true }),
      apiUrl: core.getInput('api-url') || 'https://app.driftverk.com',
      timeoutMs: parseTimeoutMinutes(core.getInput('timeout') || '12') * 60_000,
    };
    const context = github.context;
    if (!context.runAttempt) context.runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1);
    result = await run({
      inputs,
      context,
      octokit: github.getOctokit(githubToken),
      fetch: globalThis.fetch,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      now: () => Date.now(),
      log: { info: core.info, notice: core.notice, warning: core.warning, error: core.error },
    });
  } catch (error) {
    result = { outcome: 'failed', url: '', environmentId: '', error: redact(error?.message ?? error, secrets) };
  }

  core.setOutput('url', result.url);
  core.setOutput('environment-id', result.environmentId);
  core.setOutput('error', result.error);
  if (result.outcome === 'failed') core.setFailed(result.error);
  else if (result.url) core.info(`Preview URL: ${result.url}`);
}

main();
