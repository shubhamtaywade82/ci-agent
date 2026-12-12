# ci-agent — GitHub Action

Advisory CI agents for GitHub repositories: policy-gated pull-request review,
failed-CI diagnosis with bounded draft autofix PRs, and scheduled improvement
scans. The Action bundles its own Node 24 runtime (`action/dist/index.js`) —
the calling repository needs no local Node.js and never clones this repository.

> Deterministic tools establish facts; the model explains and proposes; policy
> gates actions; normal CI and human review decide acceptance. **The agent
> never approves or merges a pull request.**

## Pinning

Consume the Action from a trusted revision: pin to a **full commit SHA**, or
to a reviewed release tag when one is published. Major tags are convenience
aliases, not security pins. The workflow invoking this Action should live on
your default branch (trusted workflow code) and read PR data through the API.

```yaml
- uses: shubhamtaywade82/ci-agent/action@<full-commit-sha>   # recommended
```

## Modes

| `mode` | What runs | Requires |
|---|---|---|
| `auto` | Routes on the workflow event (`issue_comment` command, `workflow_run` failure, schedule) | event-appropriate inputs |
| `review` | One COMMENT-only review of a PR (fork/draft PRs are explicit skips, never failures) | `pr-number`; `expected-head-sha` when triggered by `repository_dispatch` |
| `fix` | Bounded draft fix for a failed CI run (same-repo PR, opt-in label, unchanged head, attempt budget) | `pr-number` + `workflow-run-id` |
| `fix-issue` | Bounded draft fix for a reported open issue (attempt ledger, policy guards, untrusted delimiters) | optional `issue-number` |
| `scan` | Evidence-backed improvement scan: runs the manifest's toolchain commands, then opens deduplicated issues (capped by `modes.scan.maxFindings`) | schedule or dispatch event |
| `doctor` | Adoption pre-flight checks (with optional live canary when `probe: true`) | nothing (no token needed unless `probe: true`) |
| `validate` | Manifest validation only, fail-closed | nothing (no token needed) |

Review autonomy is always `comment`. Fix autonomy is always `draft-pr`: it
never commits to a contributor branch and never merges.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | `auto` | `auto \| review \| fix \| fix-issue \| scan \| doctor \| validate` |
| `config` | `.nemesis/ci-agent.yml` | Path to the policy manifest |
| `github-token` | `github.token` | Token for the GitHub adapter. Autofix mutation requires a GitHub **App installation token** — personal tokens are not a substitute for paths that must trigger downstream CI |
| `pr-number` | — | Pull request number (`review` / `fix`) |
| `expected-head-sha` | — | Expected PR head SHA from a trusted dispatcher (`review` via `repository_dispatch`; shape-checked, verified against the live PR before any cloud consultation) |
| `workflow-run-id` | — | Failed workflow run id (`fix`) |
| `issue-number` | — | Issue number (`fix-issue`; empty picks the highest-priority open issue carrying the opt-in label) |
| `review-kind` | — | Focused review scope: `correctness \| security \| testing \| architecture \| performance \| maintainability \| documentation \| custom` |
| `review-instruction` | — | Custom focus instruction when `review-kind: custom` (<= 500 chars; passed via env) |
| `probe` | `false` | Run live Ollama Cloud connectivity canary inside `doctor` mode |
| `ollama-api-key` | — | Ollama Cloud API key, usually `${{ secrets.OLLAMA_API_KEY }}` |
| `ollama-host` | `https://ollama.com` | Ollama Cloud endpoint |
| `model-review` / `model-fix` / `model-scan` | — | Per-mode model tags, usually `${{ vars.OLLAMA_MODEL_* }}` |
| `ollama-model` | — | Default model tag when the per-mode tags are unset |

## Outputs

| Output | Meaning |
|---|---|
| `mode` | The mode that actually ran |
| `outcome` | e.g. `reviewed`, `skip-fork`, `no-opt-in`, `abort-fail-closed` |
| `reason` | Human-readable detail when set |
| `verdict` (`doctor`) | `pass` / `fail` |
| `valid` (`validate`) | `true` / `false` |

## Exit codes (failure semantics)

| code | meaning |
|---|---|
| 0 | success, or a benign skip (fork/draft PR, missing opt-in label, attempt cap, duplicate, unconfigured key) |
| 1 | fail-closed abort — schema/policy refusal; a human should look |
| 2 | configuration error — invalid manifest, missing env/token |

`doctor` fails (exit 2) only on hard pre-flight failures; warnings are
annotations. `validate` needs no token and never calls a model.

## Permissions, secrets and variables

Minimal grants for a review caller (declare them on the calling workflow):

```yaml
permissions:
  contents: read
  pull-requests: write   # posting the COMMENT review
  checks: read           # review gate reads check runs
  statuses: read
  issues: write          # must-fix findings are filed as issues
```

| Name | Kind | Needed for |
|---|---|---|
| `OLLAMA_API_KEY` | Secret | any model-backed mode (review/fix/scan) |
| `OLLAMA_MODEL_REVIEW` / `_FIX` / `_SCAN` | Repository variable | model tags |
| `CI_AGENT_APP_ID` + `CI_AGENT_APP_PRIVATE_KEY` | Variable / Secret | autofix and issue-driven draft fixes (App installation token minted by the caller workflow) |

Autofix also needs a repository label (default `nemesis:autofix`) applied to
the PR (or, for `fix-issue`, to the issue) as the explicit opt-in. Install the
GitHub App with Actions: read, Contents: write, Issues: write, Pull requests:
write — the issue-driven fix posts attempt comments on the issue and pushes
the draft PR branch with the installation token.

## Events

The Action is event-driven and safe because no PR source is ever checked out
or executed: agent code runs from the trusted default-branch workflow, and PR
diffs/logs enter as data through the GitHub API. Supported caller patterns:

- `issue_comment` — `/nemesis review` comment command (OWNER/MEMBER/COLLABORATOR only)
- `repository_dispatch` — trusted webhook dispatcher with `pr_number` and `head_sha` (recommended for review)
- `workflow_run` — after a failed CI run (fix mode)
- `schedule` / `workflow_dispatch` — scans and doctor/validate

## Examples

- Sample `.nemesis/ci-agent.yml` manifests per toolchain: [`examples/`](examples/) — npm, pnpm, Bun, Ruby, Go, Cargo, monorepo.
- A ready-to-copy external caller workflow that uses this Action **without cloning this repository**: [`fixture/`](fixture/).
- The self-improvement loop (scheduled scan → issues → opt-in issue-driven draft fix PRs): [`fixture/ci-agent-improve.yml`](fixture/ci-agent-improve.yml).

## First-run flow

```bash
npx @nemesis-oss/ci-agent init        # generate a conservative manifest (idempotent)
npx @nemesis-oss/ci-agent validate    # fail-closed manifest validation, no token needed
npx @nemesis-oss/ci-agent doctor      # pre-flight: manifest, model tag, token class, CI coupling
```

Then add the caller workflow (see `fixture/`) with the permissions above, run
`mode: validate` and `mode: doctor` once on `workflow_dispatch`, and only then
enable review/fix/scan. `init` never touches branch protection, repository
secrets or existing workflows.

## Security model

- No execution of untrusted PR code; PR diffs and logs are data.
- COMMENT-only reviews — never approve/request-changes/merge.
- Autofix: same-repo target, unchanged expected head SHA, opt-in label, bounded attempts/files/paths, draft PR only.
- Model output is schema-validated; invalid output fails closed.
- Source transmission to the cloud defaults to **off**; opt in via
  `dataPolicy.sendSourceToCloud` only with repository-owner approval.
- Audit records (JSONL) carry evidence hashes and decision metadata, never secrets.

Full documents: [`docs/THREAT-MODEL.md`](../docs/THREAT-MODEL.md),
[`docs/CONFIGURATION.md`](../docs/CONFIGURATION.md),
[`docs/operations.md`](../docs/operations.md), and the
[repository README](../README.md).
