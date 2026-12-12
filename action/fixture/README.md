# External fixture — invoking the Action without cloning ci-agent

This directory is the external-consumer contract (plan C3/CI-003): two
workflow templates a **different repository** copies verbatim to consume the
published Action. Neither template clones this repository, and neither needs
a local Node.js — the Action bundles its own runtime.

| Template | What it proves |
|---|---|
| `validate.yml` | The manifest validates and the doctor pre-flight passes, with zero credentials and no model calls — safe to run first |
| `ci-agent-review.yml` | A full advisory review round-trip: COMMENT-only review posted through the API, PR data read as data, PR source never checked out |
| `ci-agent-improve.yml` | The self-improvement loop: a scheduled scan that runs the manifest's toolchain commands, opens deduplicated issues, and an opt-in issue-driven fix job that opens a DRAFT PR against the default branch through a GitHub App token |

## Adoption order (copy one file at a time)

1. Run `npx @nemesis-oss/ci-agent init` in the target repository root (or copy a sample manifest from `../examples/`).
2. Copy `validate.yml`, replace `<full-commit-sha>` with the pinned revision, run it on `workflow_dispatch`. Green means the manifest contract holds.
3. Add `OLLAMA_API_KEY` (secret) and `OLLAMA_MODEL_REVIEW` (variable).
4. Copy `ci-agent-review.yml`, replace the pin, and dispatch it with a PR number and expected head SHA (or wire a trusted `repository_dispatch` dispatcher). The Action's outputs (`mode`, `outcome`, `reason`) appear on the run.
5. Improvement loop: copy `ci-agent-improve.yml` to get the weekly evidence-backed scan (issues) and the opt-in issue-driven draft-fix job. Add the `OLLAMA_MODEL_SCAN` / `OLLAMA_MODEL_FIX` variables and the GitHub App credentials (`CI_AGENT_APP_ID` variable, `CI_AGENT_APP_PRIVATE_KEY` secret); see the [Action README](../README.md) for the token, opt-in label and attempt-budget contract before enabling it. A human adds the opt-in label to an issue to authorize each draft-fix attempt.

## Least-privilege notes

`validate.yml` needs only `contents: read`. `ci-agent-review.yml` declares the
minimum review grant set (`pull-requests: write` for the comment review,
`checks`/`statuses: read` for the gate, `issues: write` for must-fix
findings). The review is advisory only and is never a required check.
