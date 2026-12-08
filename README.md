# Driftverk preview action

A GitHub Action that manages Driftverk preview environments for pull requests or long-lived branches:

- On an open pull request (`opened`, `synchronize`, `reopened`) — or with `operation: up` — it claims a prepared preview from a Driftverk project setup, waits until the environment is running, optionally checks out the target commit and runs an update command inside the environment (with optional GitHub Actions artifact URL handoff), and posts a sticky comment on pull requests with the preview URLs.
- On a closed pull request — or with `operation: down` — it finds the preview environment and deletes it.

The action is bundled into `dist/`, so it runs without `npm install` on the runner. It covers claiming, waiting, updating the environment, commenting, and cleanup. It does not cover scheduled reconcile, one-time seeding, or installing the Driftverk CLI.

## Usage

Add the API key as the repository secret `DRIFTVERK_API_KEY` and the project setup ID as the repository variable `DRIFTVERK_PROJECT_SETUP`. Grant `pull-requests: write` so the action can post and update the sticky comment, and add `actions: read` when using `artifact-id` or `artifact-name`.

```yaml
name: Driftverk PR previews

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  pull-requests: write
  actions: read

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
          artifact-name: acme-web-dist
          port-labels: 8080=Web,4000=API
          comment-marker: "<!-- driftverk-preview sha={sha} -->"
          comment-marker-prefix: "<!-- driftverk-preview "
      - if: steps.preview.outputs.url != ''
        run: echo "Preview for acme/app is at ${{ steps.preview.outputs.url }}"
```

### Long-lived previews without a pull request

To run a preview outside a `pull_request` event (for example on `push` to a branch or `workflow_dispatch`), set `key`, `operation`, and — for `operation: up` — `ref`. In this mode the action skips reading a pull request and automatically skips the sticky PR comment (`pull-requests: write` is not needed).

> **Control-plane key format:** Today the Driftverk control plane only accepts keys matching `^gh-[0-9]+-pr-[1-9][0-9]*$` (max 63 characters), and preview API keys are scoped to a prefix such as `gh-<repoId>-pr-`. Until the control plane accepts other key formats, pass a custom `key` in that form using a synthetic positive number for `<n>` (for example `gh-${{ github.repository_id }}-pr-900001` for a long-lived branch preview).

If `ref` is not already a full 40- or 64-character lowercase commit SHA (for example a branch name or tag), the action resolves it through the GitHub commits API using `github-token`, which requires `contents: read`. For `operation: down`, only `key` and `operation` are required (`ref` is not needed).

```yaml
name: Long-lived branch preview

on:
  push:
    branches: [staging]
  workflow_dispatch:
    inputs:
      operation:
        type: choice
        options: [up, down]
        default: up
      ref:
        type: string
        default: staging

permissions:
  contents: read

concurrency:
  group: driftverk-preview-staging
  cancel-in-progress: false

jobs:
  preview:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - id: preview
        uses: Simskii/driftverk-preview-action@v1
        with:
          api-key: ${{ secrets.DRIFTVERK_API_KEY }}
          project-setup: ${{ vars.DRIFTVERK_PROJECT_SETUP }}
          key: gh-${{ github.repository_id }}-pr-900001
          ref: ${{ inputs.ref || github.sha }}
          operation: ${{ inputs.operation || 'up' }}
          command: ./scripts/preview-update.sh
      - if: steps.preview.outputs.url != ''
        run: |
          echo "Preview for acme/web (${{ steps.preview.outputs.environment-id }}): ${{ steps.preview.outputs.url }}"
          echo "All public URLs: ${{ steps.preview.outputs.urls }}"
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | no* | | Driftverk preview automation API key. Required unless `skip-if-missing-key` is `true`. Cleanup needs the `delete` scope. |
| `project-setup` | yes | | Driftverk project setup ID. |
| `api-url` | no | `https://app.driftverk.com` | Control-plane origin. An origin only, no trailing path. |
| `timeout` | no | `12` | Overall timeout in **minutes** covering claim, wake, and `command`. A plain number means minutes; `12m` is also accepted. |
| `github-token` | no | `${{ github.token }}` | Reads the pull request, resolves a non-SHA `ref` (needs `contents: read`), resolves optional workflow artifacts (needs `actions: read`), and writes the sticky comment (needs `pull-requests: write`). |
| `key` | no | `""` | Custom preview key. Defaults to `gh-<repoId>-pr-<number>` on `pull_request` events. Must use lowercase letters, digits, and hyphens (max 63 characters). Today the control plane only accepts `gh-<repoId>-pr-<n>` keys (use a synthetic positive `<n>` for branch previews until other formats are supported). |
| `ref` | no | `""` | Commit SHA or git ref (branch, tag, short SHA) to deploy. Defaults to the pull request head SHA. Non-SHA refs are resolved to a full lowercase commit SHA via the GitHub API (`contents: read`). Not needed when `operation` is `down`. |
| `operation` | no | `""` | `up` or `down`. Without it, pull request state decides (`open` → `up`, `closed` → `down`). Required outside `pull_request` events. |
| `command` | no | `""` | Trusted shell command run as `root` inside the environment from its workspace (`workspace_path` or `repo-dir`) after checking out the target commit. |
| `repo-dir` | no | `""` | Absolute path (starting with `/`) inside the environment to run `command` in. Overrides `workspace_path`. |
| `artifact-id` | no | `""` | Numeric GitHub Actions artifact ID whose signed download URL is resolved right before `command` runs and exported via `artifact-env`. Wins over `artifact-name` if both are set. Requires `command`. |
| `artifact-name` | no | `""` | Artifact name in the current workflow run (newest by `created_at` on exact match) resolved right before `command` runs and exported via `artifact-env`. Requires `command` and `actions: read`. |
| `artifact-env` | no | `PREVIEW_CLIENT_ARTIFACT_URL` | Environment variable name exported to `command` with the resolved signed artifact URL. Must match `/^[A-Za-z_][A-Za-z0-9_]*$/`. |
| `comment` | no | `true` | Set to `false` to disable posting or updating the sticky pull request comment. Automatically skipped outside `pull_request` events. |
| `comment-marker` | no | `<!-- driftverk-preview -->` | Single-line marker placed on line 1 of the comment. Supports `{sha}` (expanded to the full re-read PR head SHA). |
| `comment-marker-prefix` | no | `""` | Optional single-line prefix matched against line 1 of existing comments (in addition to exact marker match), restricted to comments authored by `github-actions[bot]` or the token owner. Supports `{sha}`. |
| `comment-template` | no | `""` | Custom comment body placed after the marker line. Supports `{status}`, `{url}`, `{links}`, `{error}`, `{run-url}`, and `{sha}`. Any template line referencing an empty `{url}` or `{error}` is omitted. |
| `port-labels` | no | `""` | Comma-separated `port=Label` pairs (e.g. `8080=Web,4000=API`) that label and order public port links (`- Label: <url>`); unlabeled public ports follow in port order. Links are only emitted when `status` is `ready`. |
| `skip-if-missing-key` | no | `false` | When `true` and `api-key` is empty, logs a notice, sets `status=skipped`, and exits 0 without calling Driftverk or GitHub. |

## Outputs

| Output | Description |
| --- | --- |
| `url` | Public preview URL when available. Empty when there is no public port URL, on skip/supersede, and after cleanup. |
| `urls` | JSON object mapping public port numbers to their `https` preview URLs (for example `{"4000":"https://...","8080":"https://..."}`). Empty string when no public port URLs are available, on skip/supersede/failure, and after cleanup. |
| `environment-id` | Driftverk environment ID when available (set on both `up` and `down`). Empty string when not available. |
| `error` | Redacted error message on failure. Empty on success. |
| `status` | Result status: `ready`, `deleted`, `absent`, `skipped`, `superseded`, or `failed`. |

## How it works

By default, the action runs on `pull_request` events and maps each pull request to the preview key `gh-<repository id>-pr-<number>`. Pull requests from forks (and runs with `skip-if-missing-key: true` and no `api-key`) are skipped with `status=skipped` and never call Driftverk.

When `key` and `operation` (plus `ref` when `operation` is `up`) are set, the action can run without a `pull_request` event and does not read a pull request or post a sticky comment. On a `pull_request` event, setting only some of `key`, `ref`, or `operation` overrides those values while the rest come from the pull request.

When reading from a pull request, the action re-reads it from the GitHub API so a late event still acts on the current state and head commit SHA. When `ref` is supplied and is not already a full lowercase 40- or 64-character hex commit SHA, the action resolves it via `GET /repos/{owner}/{repo}/commits/{ref}` (requiring `contents: read`).

**Claim, wait, and update** (pull request is open): the action claims a prepared preview for the key and polls the environment every 2 seconds until it is `running` with no active operation. Each lifecycle phase (`claim`, `wait-poll`, `artifact-list`/`artifact-lookup`, `execution-create`, `execution-poll`, `cleanup`) is logged, and transient network errors during claim, wait-poll, and execution are retried with short backoff (preserving `Idempotency-Key`). When `command` is set, the claim includes `sequence` (`GITHUB_RUN_ID`) and `revision` (the PR head SHA); if a newer run supersedes this run (`409 preview_superseded`), the action logs a notice, sets `status=superseded`, leaves the comment unchanged, and exits 0. When `artifact-id` or `artifact-name` is set, the action resolves a short-lived signed download URL right after claim+wait (using `actions: read`), masks it as a secret, and exports it as `artifact-env` inside the update script right before `sh -c`. Otherwise it checks out the PR head SHA in the environment's `workspace_path` (or `repo-dir`), verifies `HEAD`, and runs `command` via `sh -c` as `root` with the remaining timeout.

**Cleanup** (pull request is closed): the action looks up the environment for the key and project setup and requests its deletion. Deletion is asynchronous; if no environment exists, cleanup succeeds with `status=absent`.

On failure (claim errors, wait timeouts, artifact lookup failures, HTTP errors after claim, or command failures/timeouts), the `error` output, job log, and pull request comment include redacted Driftverk environment details (`error_message`, `blocked_reason`, `last_failed_operation`) and, for nonzero command exits, a redacted tail of the last ~10 lines of command output. API keys, GitHub tokens, signed artifact URLs, bearer credentials, and URLs are always redacted.

The sticky comment is identified by an exact trimmed first-line match on `comment-marker` (with `{sha}` expanded to the re-read PR head SHA) or a first-line prefix match on `comment-marker-prefix`, restricted to comments authored by `github-actions[bot]` or the authenticated token owner. Only public ports and plain `https` preview URLs are posted, formatted as `- Label: <url>` in `port-labels` order and emitted only when `status` is `ready`. By default the comment includes the main preview URL, the public port links, and `Commit: <sha7>`. If the comment cannot be written, the action logs a warning and still reports the Driftverk result.

## Development

```sh
npm ci
npm test
npm run build   # bundles src/index.js into dist/ with @vercel/ncc
```

Commit `dist/` after changing `src/`. CI fails when `dist/` is out of date.
