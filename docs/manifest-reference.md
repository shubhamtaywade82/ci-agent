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
| toolchain.commands.install / lint | (optional) | install runs before verify; a failed install is itself a finding |
| toolchain.commandTimeoutMs | 120000 | per-command timeout for scan evidence collection |
| toolchain.passEnv | [] | env variables scan commands may read beyond PATH/HOME/TMPDIR (secrets are never inherited implicitly) |
| modes.review.autonomy | comment | `comment` \| `issue` \| `draft-pr` ceiling |
| modes.review.maxChunks | 6 | chunks reviewed per run, not per PR: the diff is split by hunk and line range so every change is in some chunk; uncovered chunks resume on the next run, and the head is recorded as reviewed only when coverage is COMPLETE |
| modes.review.maxInputTokens | 30000 | per-request input ceiling: every review and verification call stays under it; repository context is trimmed, or dropped for that chunk, to fit |
| modes.fix.optInLabel | nemesis:autofix | label gate before any patch |
| modes.fix.maxAttempts | 2 | recursion guard for fix branches |
| modes.fix.maxFiles / maxFileBytes | 5 / 60000 | proposal budgets |
| modes.fix.minConfidence | medium | `low` proposals become comment-only |
| modes.scan.autonomy | issue | issues only by default |
| modes.scan.maxFindings | 15 | output budget: max issues opened per scan run (the model's list is truncated to it) |
| policy.allowPaths / denyPaths | src/tests/docs vs .github/locks/.env | glob grammar: `**` dirs, `*` segment, `?` char |
| dataPolicy.sendSourceToCloud | false | false blocks LLM consultation; `true` needs repository-owner approval |
| dataPolicy.redactPaths | `**/.env*`, `**/*secret*`, `**/credentials*` | paths never sent to the model. A changed file that matches is excluded from review; an imported file that matches is named, not included as repository context |
| audit.format | jsonl | append-only, sanitized of token shapes |
