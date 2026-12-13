# Threat model

| Threat | Control |
|---|---|
| Prompt injection in repository content/logs | Treat all retrieved text as data; model has no tools |
| Fork PR secret exposure | Review workflow is triggered by trusted default-branch events; fork PRs are rejected before model invocation |
| PR-controlled workflow execution | Review uses issue_comment/repository_dispatch; workflow exists on and runs from default branch |
| Privileged PR-code execution | Review reads diff via API; workflow_run fix checks out default branch; no PR-head checkout |
| Path traversal | Reject absolute paths, drive paths and parent traversal |
| Workflow/credential changes | Hard-deny .github, env/secret files, manifests, lockfiles and migrations |
| Malicious patch output | Zod validation, path policy, confidence/risk gate, file/byte budget, draft PR only |
| Credential misuse | Short-lived repository-scoped GitHub App token |
| Secrets exposed to scan commands | Commands run with a minimal environment; explicit passEnv allowlist; allowlisted values redacted from evidence |
| Runaway command | Per-command deadline and process termination |
| Duplicate autofix workflow runs | Deterministic branch per PR head SHA; existing draft/orphan branch detection; workflow concurrency |
| Policy self-modification | `.nemesis/**` is hard-denied for patches regardless of `allowPaths` |
| Markdown/mention injection via model output | Model text is escaped (`<`, `@`, `![`) before posting comments, issues and PR bodies |
| Silent review gaps | Every change is partitioned into some chunk (no truncation); reviews state COMPLETE/PARTIAL coverage and list pending, failed and intentionally excluded items separately; a PARTIAL head is never recorded as reviewed, so the next run resumes |
| Findings that assert code which does not exist | Each candidate finding is judged by a second model call that must quote evidence. A verdict counts only when every quote appears verbatim (whitespace-normalized) in the diff chunk or in the repository file it names. Unverified candidates are dropped and counted; a run verifies at most 40 candidates |
| Repository content sent beyond the diff | Imports of each changed file are read at the PR head and sent with the review. Files matching `dataPolicy.redactPaths` are never sent: a matching changed file is excluded from review, and a matching import is named but not included. Missing, unreadable, redacted and over-budget imports are named in the prompt so a finding about them can be checked |
| Comment trigger by under-privileged user | Commenter's repository permission is checked via API (write/maintain/admin required), in addition to the workflow `author_association` filter |
| Malicious install scripts in the secret-bearing job | `npm ci --ignore-scripts` with a committed lockfile |
| Oversized review comment rejected by GitHub | Each comment section has a character budget with an explicit "omitted" note |
| Audit leakage | Store hashes and metadata only |

## Residual risk

Valid structured output is not proof of correct code. Verification bounds what a finding may claim about the code, because every quote must exist in the shown code; it does not prove that the judgement about that code is right. CI and human review remain mandatory. Each repository owner is responsible for approving transmission of source material to Ollama Cloud.
