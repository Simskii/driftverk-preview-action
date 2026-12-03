# Driftverk preview action

A GitHub Action that gives each pull request a Driftverk preview environment:

- On an open pull request (opened, synchronize, reopened), it claims a prepared preview from a Driftverk project setup, waits until the environment is running, and posts a sticky comment with the preview URL.
- On a closed pull request, it finds the preview environment and deletes it.

The action is bundled into `dist/`, so it runs without `npm install` on the runner.

This version does not run an in-environment update command (for example, deploying the pull request's commit inside the preview). It only claims, waits for, reports on and deletes the preview.

## Usage

Add the API key as the repository secret `DRIFTVERK_API_KEY` and the project setup ID as the repository variable `DRIFTVERK_PROJECT_SETUP`.

Use `@v1` for the latest v1 release, or pin to a full commit SHA for immutable workflows.

```yaml
name: Driftverk PR previews

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: driftverk-preview-${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  preview:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - id: preview
        uses: Simskii/driftverk-preview-action@v1
        with:
          api-key: ${{ secrets.DRIFTVERK_API_KEY }}
          project-setup: ${{ vars.DRIFTVERK_PROJECT_SETUP }}
      - if: steps.preview.outputs.url != ''
        run: echo "Preview for acme/app is at ${{ steps.preview.outputs.url }}"
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | yes | | Driftverk preview automation API key. Cleanup needs the `delete` scope. |
| `project-setup` | yes | | Driftverk project setup ID. |
| `api-url` | no | `https://app.driftverk.com` | Control-plane origin. An origin only, no trailing path. |
| `timeout` | no | `12` | Wait timeout in **minutes**. A plain number means minutes; `12m` is also accepted. |
| `github-token` | no | `${{ github.token }}` | Reads the pull request and writes the sticky comment. Needs `pull-requests: write`. |

## Outputs

| Output | Description |
| --- | --- |
| `url` | Public preview URL when available. Empty when there is no public port URL, and after cleanup. |
| `environment-id` | Driftverk environment ID. |
| `error` | Redacted error message on failure. Empty on success. |

## How it works

The action runs only for `pull_request` events and fails outside one. Pull requests from forks are skipped with a notice and never reach Driftverk. Each pull request maps to the preview key `gh-<repository id>-pr-<number>`.

The action re-reads the pull request from the GitHub API, so a late event still acts on the current state.

**Claim and wait** (pull request is open): the action claims a prepared preview for the key, then polls the environment every 2 seconds until it is `running` with no active operation. It fails if the environment becomes `failed`, `degraded` or `deleted`, or if the timeout passes. When a previous preview for the same key is still being deleted, the claim is retried for a short while.

**Cleanup** (pull request is closed): the action looks up the environment for the key and project setup and requests its deletion. Deletion is asynchronous; the action does not wait for it. If there is no environment, cleanup succeeds.

On failure, the `error` output, the job log and the pull request comment include the Driftverk failure details (`error_message`, `blocked_reason`, `last_failed_operation`). All error text is redacted: API keys, GitHub tokens, bearer credentials and URLs are removed, and messages are capped in length.

The action keeps one comment per pull request, marked with `<!-- driftverk-preview -->`, and updates it on each run. Only plain `https` preview URLs are posted. If the comment cannot be written, the action logs a warning and still reports the Driftverk result.

## Development

```sh
npm ci
npm test
npm run build   # bundles src/index.js into dist/ with @vercel/ncc
```

Commit `dist/` after changing `src/`. CI fails when `dist/` is out of date.
