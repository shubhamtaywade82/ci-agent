# Manifest reference (`.nemesis/ci-agent.yml`)

Every field with defaults; omitted sections fall back to the most conservative
behavior. Validation rejects: `autoMerge: true`, `proprietary` +
`sendSourceToCloud: true`, non-positive budgets, malformed types.

| field | default | notes |
| --- | --- | --- |
| version | 1 | only supported version |
| enabled | true | master switch |
| toolchain.adapter | auto | `node-npm`, `node-pnpm`, `node-yarn`, `bun`, `python-uv`, `python-poetry`, `python-pip`, `go`, `rust`, `jvm-maven`, `jvm-gradle`, `dotnet`, `docker`, `terraform`, `generic-make` |
| toolchain.commands.verify | (detected) | required when the stack is unknown |
| modes.review.autonomy | comment | `comment` \| `issue` \| `draft-pr` ceiling |
| modes.fix.optInLabel | nemesis:autofix | label gate before any patch |
| modes.fix.maxAttempts | 2 | recursion guard for fix branches |
| modes.fix.maxFiles / maxFileBytes | 5 / 60000 | proposal budgets |
| modes.fix.minConfidence | medium | `low` proposals become comment-only |
| modes.scan.autonomy | issue | issues only by default |
| policy.allowPaths / denyPaths | src/tests/docs vs .github/locks/.env | glob grammar: `**` dirs, `*` segment, `?` char |
| dataPolicy.sendSourceToCloud | true | false + proprietary blocks LLM consultation |
| audit.format | jsonl | append-only, sanitized of token shapes |

## Review: kinds, findings and the gate

| field | default | notes |
| --- | --- | --- |
| modes.review.findingIssues.enabled | false | must-fix findings become issues, so the issue repair can pick them up |
| modes.review.findingIssues.cap | 3 | new issues per review, most severe first |
| modes.review.findingIssues.label | ai-review-finding | label on every finding issue; the dedupe query uses it |
| modes.review.gate.skipLabel | no-ai-review | a PR carrying this label is never reviewed automatically |
| modes.review.gate.selfChecks | advisory review (ollama cloud) | the review's own check names, excluded from "other checks" |
| modes.review.gate.maxChangedLines | (unset) | optional cap on additions plus deletions |
| modes.review.gate.waitSeconds | 300 | how long to wait for other checks to finish; 0 disables the wait |

The review kind is set per run by `REVIEW_KIND` (`correctness`, `security`, `testing`, `architecture`,
`performance`, `maintainability`, `documentation`, `custom`); `custom` also needs `REVIEW_INSTRUCTION`.
An unknown kind is a configuration error. Every trigger passes the gate, including manual ones.

## Reported-issue repair

| field | default | notes |
| --- | --- | --- |
| modes.issueRepair.enabled | false | off until a repository opts in |
| modes.issueRepair.autonomy | draft-pr | must be `draft-pr`; any other value is rejected, because repairs are never committed directly |
| modes.issueRepair.maxAttempts | 2 | attempts per issue, counted from this agent's own markers (bot-authored only) |
| modes.issueRepair.maxFiles | 5 | files one proposal may change |
| modes.issueRepair.maxEditBytes | 60000 | per-file size limit for candidates and edits |
| modes.issueRepair.pickLimit | 25 | open issues examined per run, highest priority first |
| modes.issueRepair.excludedLabels | wontfix, duplicate, invalid, question, blocked, no-auto-fix | labels that take an issue out of the queue |

Run it with `CI_AGENT_MODE=issue-repair` (a scheduled workflow) or a workflow_dispatch selecting `issue-repair`.
`ISSUE_NUMBER` restricts the run to one issue. Edits are exact-match and verified at the head the commit sits on;
paths must pass `policy.allowPaths`, and the always-deny rules (workflows, lockfiles, secrets, migrations) apply.
