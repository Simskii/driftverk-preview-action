# Driftverk preview action

A GitHub Action that manages Driftverk preview environments for pull requests or long-lived branches:

- On an open pull request (`opened`, `synchronize`, `reopened`) — or with `operation: up` — it claims a prepared preview from a Driftverk project setup, waits until the environment is running, optionally checks out the target commit and runs an update command inside the environment (with optional GitHub Actions artifact URL handoff), and posts a sticky comment on pull requests with the preview URLs.
- On a closed pull request — or with `operation: down` — it finds the preview environment and deletes it.
- On a schedule or manual run with `operation: keep-alive`, it renews the leases of existing claimed previews for all open non-fork pull requests plus any extra keys in `keys`.

The action is bundled into `dist/`, so it runs without `npm install` on the runner. It covers claiming, waiting, updating the environment, commenting, lease renewal (`keep-alive`), and cleanup. It does not cover one-time seeding or installing the Driftverk CLI.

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

Pass an optional `alias` (for example `acme-web-${{ github.ref_name }}`) to get a readable preview URL like `https://8080-acme-web-staging.<preview-domain>/` instead of `https://8080-<uuid>.…`. Aliases must match `^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$` (1–57 lowercase letters, digits, or hyphens, not starting or ending with a hyphen). Re-claiming the same `key` with the same `alias` is idempotent, while aliases are unique across active previews (claiming an alias already used by another preview fails with HTTP `409` `preview_alias_in_use`). `alias` only applies to `operation: up` and is ignored for `down` and `keep-alive`.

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
          alias: acme-web-${{ github.ref_name }}
          ref: ${{ inputs.ref || github.sha }}
          operation: ${{ inputs.operation || 'up' }}
          command: ./scripts/preview-update.sh
      - if: steps.preview.outputs.url != ''
        run: |
          echo "Preview for acme/web (${{ steps.preview.outputs.environment-id }}): ${{ steps.preview.outputs.url }}"
          echo "All public URLs: ${{ steps.preview.outputs.urls }}"
```

### Per-call preview sizing

By default, previews inherit CPU and memory from the Driftverk project setup. Set `cpu` (vCPU: `1`, `2`, `4`, or `8`) and/or `memory` (GB: `1`, `2`, `4`, `8`, or `16`) as plain integers without units to override resources on individual `up` calls — for example, smaller environments for pull requests while leaving a staging branch preview on the project setup default:

```yaml
# Pull request preview (smaller per-PR override)
- uses: Simskii/driftverk-preview-action@v1
  with:
    api-key: ${{ secrets.DRIFTVERK_API_KEY }}
    project-setup: ${{ vars.DRIFTVERK_PROJECT_SETUP }}
    cpu: 2
    memory: 2
    command: ./scripts/preview-update.sh

# Staging branch preview (omits cpu/memory to use project setup defaults)
- uses: Simskii/driftverk-preview-action@v1
  with:
    api-key: ${{ secrets.DRIFTVERK_API_KEY }}
    project-setup: ${{ vars.DRIFTVERK_PROJECT_SETUP }}
    key: gh-${{ github.repository_id }}-pr-900001
    alias: acme-web-staging
    ref: ${{ github.sha }}
    operation: up
    command: ./scripts/preview-update.sh
```

`cpu` and `memory` can be set independently, only apply to `operation: up`, and are ignored for `down` and `keep-alive`.

### Persistent previews

Set `persistent: true` on `operation: up` to mark a preview as persistent (for example, a long-lived staging branch preview). A persistent preview is never auto-stopped or expired and is removed only by an explicit `down`. This requires a Driftverk control plane that supports `persistent` on claim.

```yaml
- uses: Simskii/driftverk-preview-action@v1
  with:
    api-key: ${{ secrets.DRIFTVERK_API_KEY }}
    project-setup: ${{ vars.DRIFTVERK_PROJECT_SETUP }}
    key: gh-${{ github.repository_id }}-pr-900001
    alias: acme-web-staging
    ref: ${{ github.sha }}
    operation: up
    persistent: true
    command: ./scripts/preview-update.sh
```

When `persistent` is omitted or empty, the `persistent` field is not sent in the claim request so a later claim never clears an existing preview's persistence. Pass `persistent: false` explicitly to send `"persistent": false` on claim. `persistent` only applies to `operation: up` and is ignored for `down` and `keep-alive`.

### Keeping preview leases alive

Use `operation: keep-alive` on a `schedule` (and/or `workflow_dispatch`) to renew leases for existing claimed previews without a `pull_request` event. It automatically includes every open non-fork pull request in the repository (`gh-<repoId>-pr-<number>`) plus any optional newline-separated extra preview keys in `keys`. It never starts or recreates environments.

```yaml
name: Driftverk preview keep-alive

on:
  schedule:
    - cron: '0 */6 * * *'
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: read

jobs:
  keep-alive:
    runs-on: ubuntu-latest
    steps:
      - uses: Simskii/driftverk-preview-action@v1
        with:
          api-key: ${{ secrets.DRIFTVERK_API_KEY }}
          operation: keep-alive
          keys: |
            acme-staging
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | no* | | Driftverk preview automation API key. Required unless `skip-if-missing-key` is `true`. Cleanup needs the `delete` scope; `keep-alive` needs the `write` scope. |
| `project-setup` | no* | `""` | Driftverk project setup ID. Required for `up` and `down`; optional filter for `keep-alive`. |
| `api-url` | no | `https://app.driftverk.com` | Control-plane origin. An origin only, no trailing path. |
| `timeout` | no | `12` | Overall timeout in **minutes** covering claim, wake, and `command`. A plain number means minutes; `12m` is also accepted. |
| `github-token` | no | `${{ github.token }}` | Reads or lists pull requests (`pull-requests: read`), resolves a non-SHA `ref` (`contents: read`), resolves optional workflow artifacts (`actions: read`), and writes the sticky comment (`pull-requests: write`). |
| `key` | no | `""` | Custom preview key. Defaults to `gh-<repoId>-pr-<number>` on `pull_request` events. Must use lowercase letters, digits, and hyphens (max 63 characters). Today the control plane only accepts `gh-<repoId>-pr-<n>` keys (use a synthetic positive `<n>` for branch previews until other formats are supported). |
| `keys` | no | `""` | Optional newline-separated extra preview keys to renew when `operation` is `keep-alive` (in addition to open non-fork pull requests). Blank lines are ignored, each key is trimmed and validated with the same rule as `key`, and duplicates are removed while preserving order. |
| `alias` | no | `""` | Optional preview URL alias (for example `acme-web-${{ github.ref_name }}`) producing a readable URL like `https://8080-<alias>.<preview-domain>/` instead of a UUID subdomain. Trimmed of surrounding whitespace and validated locally against `^[a-z0-9](?:[a-z0-9-]{0,55}[a-z0-9])?$` (1–57 lowercase letters, digits, or hyphens; cannot start or end with a hyphen). Unique across active previews (`409 preview_alias_in_use` if used by another preview); re-claiming the same `key` with the same `alias` is idempotent. Only used when `operation` is `up`; ignored for `down` and `keep-alive`. |
| `cpu` | no | `""` | Optional preview vCPU count (`1`, `2`, `4`, or `8`; plain integer without units). Overrides the project setup default when set and sent as `cpu` on claim. Only used when `operation` is `up`; ignored for `down` and `keep-alive`. |
| `memory` | no | `""` | Optional preview memory in **GB** (`1`, `2`, `4`, `8`, or `16`; plain integer without units). Overrides the project setup default when set and sent as `memory_mb` (`memory * 1024`) on claim. Only used when `operation` is `up`; ignored for `down` and `keep-alive`. |
| `persistent` | no | `""` | Optional boolean (`true` or `false`). When `true`, sends `"persistent": true` on claim so the preview is never auto-stopped or expired and is removed only by an explicit `down`. When explicitly `false`, sends `"persistent": false`; when omitted or empty, the field is not sent so a later claim never clears persistence. Requires a control plane that supports `persistent` on claim. Only used when `operation` is `up`; ignored for `down` and `keep-alive`. |
| `public` | no | `""` | Set `false` for internal access only, with no platform or custom domain preview URLs. Both `url` and `custom-url` stay empty. Set `true` to enable public URLs. Omit or leave empty to preserve the existing setting. Requires a control plane that supports `public` on claim. Applies only to `up` and is ignored for `down` and `keep-alive`. |
| `ref` | no | `""` | Commit SHA or git ref (branch, tag, short SHA) to deploy. Defaults to the pull request head SHA. Non-SHA refs are resolved to a full lowercase commit SHA via the GitHub API (`contents: read`). Not needed when `operation` is `down` or `keep-alive`. |
| `operation` | no | `""` | `up`, `down`, or `keep-alive`. Without it, pull request state decides (`open` → `up`, `closed` → `down`). Required outside `pull_request` events. |
| `command` | no | `""` | Trusted shell command run as `root` inside the environment from its workspace (`workspace_path` or `repo-dir`) after checking out the target commit. |
| `repo-dir` | no | `""` | Absolute path (starting with `/`) inside the environment to run `command` in. Overrides `workspace_path`. |
| `artifact-id` | no | `""` | Numeric GitHub Actions artifact ID whose signed download URL is resolved right before `command` runs and exported via `artifact-env`. Wins over `artifact-name` if both are set. Requires `command`. |
| `artifact-name` | no | `""` | Artifact name in the current workflow run (newest by `created_at` on exact match) resolved right before `command` runs and exported via `artifact-env`. Requires `command` and `actions: read`. |
| `artifact-env` | no | `PREVIEW_CLIENT_ARTIFACT_URL` | Environment variable name exported to `command` with the resolved signed artifact URL. Must match `/^[A-Za-z_][A-Za-z0-9_]*$/`. |
| `comment` | no | `true` | Set to `false` to disable posting or updating the sticky pull request comment. Automatically skipped outside `pull_request` events. |
| `comment-marker` | no | `<!-- driftverk-preview -->` | Single-line marker placed on line 1 of the comment. Supports `{sha}` (expanded to the full re-read PR head SHA). |
| `comment-marker-prefix` | no | `""` | Optional single-line prefix matched against line 1 of existing comments (in addition to exact marker match), restricted to comments authored by `github-actions[bot]` or the token owner. Supports `{sha}`. |
| `comment-template` | no | `""` | Custom comment body placed after the marker line. Supports `{status}`, `{url}`, `{custom-url}`, `{links}`, `{error}`, `{run-url}`, and `{sha}`. Any template line referencing an empty `{url}`, `{custom-url}`, or `{error}` is omitted. |
| `port-labels` | no | `""` | Comma-separated `port=Label` pairs (e.g. `8080=Web,4000=API`) that label and order public port links (`- Label: <url>`); unlabeled public ports follow in port order. Links are only emitted when `status` is `ready`. |
| `skip-if-missing-key` | no | `false` | When `true` and `api-key` is empty, logs a notice, sets `status=skipped`, and exits 0 without calling Driftverk or GitHub. |

## Outputs

| Output | Description |
| --- | --- |
| `url` | Public platform preview URL when available (portless `https://<preview-id>.<preview-domain>/` when eligible, otherwise port-prefixed). Empty when there is no public port URL, on skip/supersede/failure, and after cleanup. |
| `custom-url` | Public preview URL on the organization's verified custom preview domain when available (for example `https://<preview-id>.preview.example.com/`). Empty string when no custom preview domain URL is available, on skip/supersede/failure, and after cleanup. |
| `urls` | JSON object mapping public port numbers to their `https` preview URLs (for example `{"4000":"https://...","8080":"https://..."}`). Empty string when no public port URLs are available, on skip/supersede/failure, and after cleanup. |
| `environment-id` | Driftverk environment ID when available (set on both `up` and `down`). Empty string when not available. |
| `error` | Redacted error message on failure. Empty on success. |
| `status` | Result status: `ready`, `deleted`, `absent`, `renewed`, `skipped`, `superseded`, or `failed`. |
| `renewed` | Number of preview leases renewed when `operation` is `keep-alive`. Empty for other operations. |
| `skipped` | Number of preview targets skipped when `operation` is `keep-alive`. Empty for other operations. |
| `failed` | Number of preview targets that failed to renew when `operation` is `keep-alive`. Empty for other operations. |
| `keep-alive-summary` | JSON object `{"renewed":[...],"skipped":[...],"failed":[...]}` of keys when `operation` is `keep-alive`. Empty for other operations. |

## How it works

By default, the action runs on `pull_request` events and maps each pull request to the preview key `gh-<repository id>-pr-<number>`. Pull requests from forks (and runs with `skip-if-missing-key: true` and no `api-key`) are skipped with `status=skipped` and never call Driftverk.

When `key` and `operation` (plus `ref` when `operation` is `up`) are set, the action can run without a `pull_request` event and does not read a pull request or post a sticky comment. On a `pull_request` event, setting only some of `key`, `ref`, or `operation` overrides those values while the rest come from the pull request.

When reading from a pull request, the action re-reads it from the GitHub API so a late event still acts on the current state and head commit SHA. When `ref` is supplied and is not already a full lowercase 40- or 64-character hex commit SHA, the action resolves it via `GET /repos/{owner}/{repo}/commits/{ref}` (requiring `contents: read`).

**Claim, wait, and update** (pull request is open): the action claims a prepared preview for the key and polls the environment every 2 seconds until it is `running` with no active operation. Each lifecycle phase (`claim`, `wait-poll`, `artifact-list`/`artifact-lookup`, `execution-create`, `execution-poll`, `cleanup`) is logged, and transient network errors during claim, wait-poll, and execution are retried with short backoff (preserving `Idempotency-Key`). When `command` is set, the claim includes `sequence` (`GITHUB_RUN_ID`) and `revision` (the PR head SHA); if a newer run supersedes this run (`409 preview_superseded`), the action logs a notice, sets `status=superseded`, leaves the comment unchanged, and exits 0. When `artifact-id` or `artifact-name` is set, the action resolves a short-lived signed download URL right after claim+wait (using `actions: read`), masks it as a secret, and exports it as `artifact-env` inside the update script right before `sh -c`. Otherwise it checks out the PR head SHA in the environment's `workspace_path` (or `repo-dir`), verifies `HEAD`, and runs `command` via `sh -c` as `root` with the remaining timeout.

**Cleanup** (pull request is closed): the action looks up the environment for the key and project setup and requests its deletion. Deletion is asynchronous; if no environment exists, cleanup succeeds with `status=absent`.

**Keep-alive** (`operation: keep-alive`): the action lists all open non-fork pull requests via the GitHub API (paginated), builds `gh-<repository id>-pr-<number>` keys, appends any extra keys from `keys`, and deduplicates while preserving order. When there are no targets it logs a notice and succeeds. Otherwise it resolves each key to its existing Driftverk environment (optionally filtered by `project-setup`) and calls `POST /v1/environments/:id/keep-alive` with a unique `Idempotency-Key` per renewal (retrying transient network errors). Missing environments, `404`, and `409` responses are skipped; other errors are recorded as failed while remaining keys continue. Outputs report `renewed`, `skipped`, `failed`, and `keep-alive-summary`, and the run fails at the end if any key failed.

On failure (claim errors, wait timeouts, artifact lookup failures, HTTP errors after claim, or command failures/timeouts), the `error` output, job log, and pull request comment include redacted Driftverk environment details (`error_message`, `blocked_reason`, `last_failed_operation`) and, for nonzero command exits, a redacted tail of the last ~10 lines of command output. API keys, GitHub tokens, signed artifact URLs, bearer credentials, and URLs are always redacted.

The sticky comment is identified by an exact trimmed first-line match on `comment-marker` (with `{sha}` expanded to the re-read PR head SHA) or a first-line prefix match on `comment-marker-prefix`, restricted to comments authored by `github-actions[bot]` or the authenticated token owner. Only public ports and plain `https` preview URLs are posted, formatted as `- Label: <url>` in `port-labels` order and emitted only when `status` is `ready`. By default the comment includes the custom preview URL (when available) followed by the platform preview URL, the public port links, and `Commit: <sha7>`. If the comment cannot be written, the action logs a warning and still reports the Driftverk result.

## Development

```sh
npm ci
npm test
npm run build   # bundles src/index.js into dist/ with @vercel/ncc
```

Commit `dist/` after changing `src/`. CI fails when `dist/` is out of date.
