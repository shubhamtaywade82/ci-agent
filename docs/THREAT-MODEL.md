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
| Comment trigger by under-privileged user | Commenter's repository permission is checked via API (write/maintain/admin required), in addition to the workflow `author_association` filter |
| Malicious install scripts in the secret-bearing job | `npm ci --ignore-scripts` with a committed lockfile |
| Oversized review comment rejected by GitHub | Each comment section has a character budget with an explicit "omitted" note |
| Audit leakage | Store hashes and metadata only |

## Residual risk

Valid structured output is not proof of correct code. CI and human review remain mandatory. Each repository owner is responsible for approving transmission of source material to Ollama Cloud.
