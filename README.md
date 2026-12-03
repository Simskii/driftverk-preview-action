# Driftverk preview action

A GitHub Action that gives each pull request a Driftverk preview environment:

- On an open pull request (`opened`, `synchronize`, `reopened`), it claims a prepared preview from a Driftverk project setup, waits until the environment is running, optionally checks out the pull request head commit and runs an update command inside the environment, and posts a sticky comment with the preview URLs.
- On a closed pull request, it finds the preview environment and deletes it.

The action is bundled into `dist/`, so it runs without `npm install` on the runner. It covers claiming, waiting, updating the environment, commenting, and cleanup. It does not cover scheduled reconcile, one-time seeding, or installing the Driftverk CLI.

## Usage

Add the API key as the repository secret `DRIFTVERK_API_KEY` and the project setup ID as the repository variable `DRIFTVERK_PROJECT_SETUP`. Grant `pull-requests: write` so the action can post and update the sticky comment.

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
          command: ./scripts/preview-update.sh
          port-labels: 8080=Web,4000=API
      - if: steps.preview.outputs.url != ''
        run: echo "Preview for acme/app is at ${{ steps.preview.outputs.url }}"
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | no* | | Driftverk preview automation API key. Required unless `skip-if-missing-key` is `true`. Cleanup needs the `delete` scope. |
| `project-setup` | yes | | Driftverk project setup ID. |
| `api-url` | no | `https://app.driftverk.com` | Control-plane origin. An origin only, no trailing path. |
| `timeout` | no | `12` | Overall timeout in **minutes** covering claim, wake, and `command`. A plain number means minutes; `12m` is also accepted. |
| `github-token` | no | `${{ github.token }}` | Reads the pull request and writes the sticky comment. Needs `pull-requests: write`. |
| `command` | no | `""` | Trusted shell command run as `root` inside the environment from its workspace (`workspace_path` or `repo-dir`) after checking out the PR head commit. |
| `repo-dir` | no | `""` | Absolute path (starting with `/`) inside the environment to run `command` in. Overrides `workspace_path`. |
| `comment` | no | `true` | Set to `false` to disable posting or updating the sticky pull request comment. |
| `comment-marker` | no | `<!-- driftverk-preview -->` | Single-line marker placed on line 1 of the comment. Existing comments are matched when their trimmed first line equals the marker exactly. |
| `comment-template` | no | `""` | Custom comment body placed after the marker line. Supports `{status}`, `{url}`, `{links}`, `{error}`, `{run-url}`, and `{sha}`. |
| `port-labels` | no | `""` | Comma-separated `port=Label` pairs (e.g. `8080=Web,4000=API`) used for public port links; unlabeled ports show their port number. |
| `skip-if-missing-key` | no | `false` | When `true` and `api-key` is empty, logs a notice, sets `status=skipped`, and exits 0 without calling Driftverk or GitHub. |

## Outputs

| Output | Description |
| --- | --- |
| `url` | Public preview URL when available. Empty when there is no public port URL, on skip/supersede, and after cleanup. |
| `environment-id` | Driftverk environment ID. |
| `error` | Redacted error message on failure. Empty on success. |
| `status` | Result status: `ready`, `deleted`, `absent`, `skipped`, `superseded`, or `failed`. |

## How it works

The action runs only for `pull_request` events and fails outside one. Pull requests from forks (and runs with `skip-if-missing-key: true` and no `api-key`) are skipped with `status=skipped` and never call Driftverk. Each pull request maps to the preview key `gh-<repository id>-pr-<number>`.

The action re-reads the pull request from the GitHub API, so a late event still acts on the current state and head commit SHA.

**Claim, wait, and update** (pull request is open): the action claims a prepared preview for the key and polls the environment every 2 seconds until it is `running` with no active operation. When `command` is set, the claim includes `sequence` (`GITHUB_RUN_ID`) and `revision` (the PR head SHA); if a newer run supersedes this run (`409 preview_superseded`), the action logs a notice, sets `status=superseded`, leaves the comment unchanged, and exits 0. Otherwise it checks out the PR head SHA in the environment's `workspace_path` (or `repo-dir`), verifies `HEAD`, and runs `command` via `sh -c` as `root` with the remaining timeout.

**Cleanup** (pull request is closed): the action looks up the environment for the key and project setup and requests its deletion. Deletion is asynchronous; if no environment exists, cleanup succeeds with `status=absent`.

On failure (claim errors, wait timeouts, HTTP errors after claim, or command failures/timeouts), the `error` output, job log, and pull request comment include redacted Driftverk environment details (`error_message`, `blocked_reason`, `last_failed_operation`) and, for nonzero command exits, a redacted tail of the last ~10 lines of command output. API keys, GitHub tokens, bearer credentials, and URLs are always redacted.

The sticky comment is identified by an exact first-line match on `comment-marker`. Only public ports and plain `https` preview URLs are posted. By default the comment includes the main preview URL, one line per public port, and `Commit: <sha7>`. If the comment cannot be written, the action logs a warning and still reports the Driftverk result.

## Development

```sh
npm ci
npm test
npm run build   # bundles src/index.js into dist/ with @vercel/ncc
```

Commit `dist/` after changing `src/`. CI fails when `dist/` is out of date.
