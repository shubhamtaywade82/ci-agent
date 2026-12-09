# Adoption guide

## 1. Workflow (one file)

```yaml
name: nemesis-agent
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_run:
    workflows: ["verify"]   # your CI workflow NAME (not filename)
    types: [completed]
  schedule:
    - cron: "0 5 * * 1"
  workflow_dispatch:
    inputs:
      mode: { type: choice, options: [scan, review, fix, doctor], default: scan }
permissions:
  contents: read
  actions: read
  pull-requests: write
  issues: write
concurrency:
  group: nemesis-agent-${{ github.ref }}
  cancel-in-progress: true
jobs:
  agent:
    if: >
      github.event_name != 'workflow_run' ||
      github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.repository.default_branch }}   # trusted agent code only
      - uses: nemesis-oss/ci-agent@v1
        with:
          mode: auto
          config: .nemesis/ci-agent.yml
          ollama-api-key: ${{ secrets.OLLAMA_API_KEY }}
          ollama-model: ${{ vars.OLLAMA_MODEL }}
          github-app-id: ${{ secrets.CI_AGENT_APP_ID }}
          github-app-private-key: ${{ secrets.CI_AGENT_APP_PRIVATE_KEY }}
```

Event → mode mapping: `pull_request` → review, failed `workflow_run` → fix,
`schedule` → scan, dispatch → selected mode.

## 2. Secrets & variables

- `OLLAMA_API_KEY` (secret) — Ollama Cloud key.
- `OLLAMA_MODEL` (variable) — pinned model tag.
- `CI_AGENT_APP_ID` / `CI_AGENT_APP_PRIVATE_KEY` (secrets, fix mode only) —
  GitHub App with `contents:write`, `pull-requests:write`, `actions:read`.
  Required because `GITHUB_TOKEN` pushes do not trigger workflow runs.

## 3. Pre-flight

Run the doctor (`mode: doctor` or `ci-agent doctor`). It checks the manifest,
key/model/token presence, and warns about the `workflow_run` name coupling (V4).

## 4. Security model

- Agent code is checked out from the default branch only; PR content enters as
  data via the GitHub API.
- Fork PRs are skipped (policy + router tests cover this).
- Denylist: `.github/**`, lockfiles, `.env*`, secrets, migrations.
- Proprietary repos: set `dataPolicy.classification: proprietary` +
  `sendSourceToCloud: false` (manifest parse rejects the unsafe combination).

## 5. Rails CI with PostgreSQL and Redis (`CI-3`)

For Rails apps (including mixed Rails + Node frontends), pair `action/examples/ruby.yml` with a pinned `ruby-ci.yml` workflow (or a job with `postgres` and `redis` services when integration tests require them):

```yaml
name: Rails CI
on: [push, pull_request]
permissions:
  contents: read
jobs:
  rails-ci:
    uses: shubhamtaywade82/engineering-workflows/.github/workflows/ruby-ci.yml@<PINNED_COMMIT_SHA>
    with:
      ruby-version: '3.3'
      lint-command: 'bundle exec rubocop'
      test-command: 'bin/rails test' # or bundle exec rspec
```

If your Rails suite needs PostgreSQL and Redis containers directly on the runner job, declare `services:` (`postgres:16-alpine` on `5432`, `redis:7-alpine` on `6379`) with `DATABASE_URL` and `REDIS_URL`, run `bundle exec rails db:prepare`, and point `ci-agent` at `workflow_run.workflows: ["Rails CI"]`.

> **npm publication note (`CI-4`):** `@nemesis-oss/ci-agent*` uses OIDC Trusted Publishing via `.github/workflows/release-please.yml`. Configure each package's **Trusted Publisher** on `npmjs.com` to trust `shubhamtaywade82/ci-agent` and workflow `release-please.yml` (until configured, GitHub Releases still carry verified tarballs + `SHA256SUMS`).
