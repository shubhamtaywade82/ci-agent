# Operations guide — installing, upgrading, rolling back, troubleshooting

Operating companion to the [README](../README.md), the [Action README](../action/README.md)
and [docs/adoption.md](adoption.md). Covers the supported runtime matrix (DOC-003,
plan section 2 mismatch 1), installation, upgrade and rollback, and the
operating failures an on-call engineer will actually see.

## Runtime support

| Surface | Supported runtime | Notes |
|---|---|---|
| CLI and library packages (`@nemesis-oss/ci-agent*`) | Node **>= 22** (declared in `engines`) | The published packages run on Node 22 LTS and 24 |
| GitHub Action (`action/`) | Bundled **Node 24** (`runs: node24`) | The Action carries its own pre-bundled `dist/index.js`; the calling repository needs no local Node and never installs dependencies |
| Development and CI of this repository | Node 24 | `npm run verify` runs the offline suite, build and pack checks |

The mismatch between the documented "Node 24+" product requirement and the
`engines: >=22` manifests was resolved deliberately (ADR in the ecosystem
plan §2): the **library/CLI contract is Node >= 22**, the **Action runtime is
whatever the bundle targets (node24)** — the two are separate distribution
surfaces and are now documented as such.

## Install (first run)

```bash
# 1. Generate the policy manifest (idempotent, conservative, never writes
#    anything but .nemesis/ci-agent.yml):
npx @nemesis-oss/ci-agent init
#    --stdout to preview; --force to replace (previous manifest -> .bak)

# 2. Validate it fail-closed — no token, no model, no network:
npx @nemesis-oss/ci-agent validate

# 3. Pre-flight the environment (manifest, model tag, token class, CI coupling):
npx @nemesis-oss/ci-agent doctor

# 4. In GitHub: add the OLLAMA_API_KEY secret and OLLAMA_MODEL_* variables,
#    copy a caller workflow from action/fixture/, pin it to a full commit SHA,
#    and dispatch `mode: validate` then `mode: doctor` before enabling review.
```

`init` never edits branch protection, repository secrets or existing
workflows. `doctor` warnings (missing optional variables, custom Ollama host)
are advisory; failures (invalid manifest, missing key in a model-backed run)
are exit 2.

## Upgrade

1. Read the CHANGELOG for the target version and the compatibility note on
   the [ecosystem registry](https://github.com/shubhamtaywade82/agentic-sdlc-kit/blob/main/ecosystem/registry.json)
   (the record for this repository tracks consumer/integration status).
2. Bump the pinned Action ref (full SHA) in the caller workflow — a one-line,
   reviewable diff.
3. Bump the CLI dependency (`npm i @nemesis-oss/ci-agent@<version>`).
4. Re-run `ci-agent validate` and `ci-agent doctor` on the new version.
5. Manifests are versioned (`version: 1`); a breaking manifest change ships as
   a new version with a documented migration, never as a silent rejection.

## Rollback

- Revert the pin diff in the caller workflow (or the CLI version in
  `package.json`) and re-run `validate`/`doctor`. The agent is stateless
  between runs; the only on-disk artifacts are the manifest and
  `.nemesis/audit.jsonl` records.
- To disable entirely: set `enabled: false` in the manifest (all modes skip),
  or remove the caller workflow. Draft fix PRs opened by the agent remain
  ordinary drafts for a human to close.
- The manifest is plain YAML under source control: `git revert` is the
  rollback for policy changes.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| exit 2 on `validate` | manifest does not parse or fails strict validation | the error names the exact field; fix the YAML, re-run |
| exit 2 on model-backed run | `OLLAMA_API_KEY`/model tag missing | configure the secret/variable (doctor D2) |
| review exits 0 with outcome `skip-fork` | the PR head repo ≠ base repo | intended: fork PRs are never reviewed |
| review exits 0 with `skip-stale` | head moved since dispatch | re-dispatch with the current head SHA |
| fix exits 0 with `no-opt-in` | PR lacks the `nemesis:autofix` label | add the label deliberately — this is the safety gate working |
| fix exits 0 with `attempt-cap` | bounded attempts exhausted | a human takes over; do not widen the budget casually |
| fix refuses despite label | token is not a GitHub App installation token | mint an installation token (see Action README); personal tokens are refused for mutation |
| exit 1 (fail-closed) | model output failed schema/policy validation | inspect `.nemesis/audit.jsonl`; a human must look — this is by design |
| deterministic CI unaffected | — | the agent is advisory; CI passes/fails without any model involvement |
| audit file missing | `audit.uploadArtifact: true` uploads it as a workflow artifact | download from the run, or set `uploadArtifact: false` to keep only the local file |

## Observability

Every run writes JSONL audit records (mode, outcome, evidence hashes, decision
metadata — never secrets or raw source) to `.nemesis/audit.jsonl` and, when
`audit.uploadArtifact` is true, uploads them as a workflow artifact. The
Action exposes `mode`/`outcome`/`reason` outputs for caller-side gating and
reporting.
