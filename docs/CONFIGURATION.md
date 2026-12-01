# Configuration reference

See `.nemesis/ci-agent.yml` for an example.

- `version`: required schema version, currently 1.
- `enabled`: global opt-out.
- `toolchain.commands`: explicit argv arrays; no shell interpolation or guessed scripts.
- `toolchain.commandTimeoutMs`: maximum run time for each configured command (default 120 seconds).
- `toolchain.passEnv`: additional environment variable names to forward to commands. Empty by default; do not forward secrets unless the command genuinely requires them and the repository owner approves.
- `modes.review`: comment-only review with chunk/input budgets.
- `modes.fix`: opt-in label, attempt limit, file count and byte budgets.
- `modes.scan`: issue-only improvement summaries and finding cap.
- `policy.allowPaths` / `denyPaths`: path rules; protected paths are denied in code as well.
- `dataPolicy.sendSourceToCloud`: defaults false; approve explicitly.
- `dataPolicy.classification`: public, internal or proprietary.
- `llm.*ModelEnv`: environment variable names for model tags.
- `audit.path`: JSONL audit file.

Unknown keys and unsupported versions fail validation. Auto-merge cannot be enabled.

## Review kinds, the gate and issue repair

- `modes.review.findingIssues`: file must-fix findings as issues (see `manifest-reference.md`).
- `modes.review.gate`: the preconditions checked before any model call. The gate reads the PR state, the labels,
  every other check on the head, and the head record in the bot's ledger, so a head is reviewed once per kind.
- `modes.issueRepair`: reported-issue repair as draft PRs against the default branch.
- Environment: `REVIEW_KIND`, `REVIEW_INSTRUCTION` (custom kind only), `ISSUE_NUMBER`, and `CI_AGENT_MODE` (lets a
  scheduled workflow select `issue-repair`).

## Installing the package

The published packages are `@nemesis-oss/ci-agent` (CLI) and its `-core`, `-github`, `-ollama-cloud` and
`-toolchains` libraries. Each GitHub release also carries the same tarballs with a `SHA256SUMS` file, so a
consumer can install a version from the release when npm is unavailable. Verify the checksum first.
