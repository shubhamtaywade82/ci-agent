# Sample `.nemesis/ci-agent.yml` manifests

One file per toolchain, all conservative: review is COMMENT-only, fix requires
the `nemesis:autofix` opt-in label and a GitHub App token, source transmission
to the cloud is **off**, and secrets/lockfiles/migrations are denied paths.

Generate a starter for your own repository with `ci-agent init` (or
`npx @nemesis-oss/ci-agent init`), then adjust `toolchain.commands` and
`policy.allowPaths` to match the project.

| File | Toolchain |
|---|---|
| `npm.yml` | Node with npm (`package-lock.json`) |
| `pnpm.yml` | Node with pnpm (`pnpm-lock.yaml`) |
| `bun.yml` | Bun (`bun.lockb`) |
| `ruby.yml` | Ruby/Bundler (`Gemfile.lock`) |
| `go.yml` | Go modules (`go.mod`) |
| `cargo.yml` | Rust/Cargo (`Cargo.lock`) |
| `monorepo.yml` | npm/pnpm workspaces monorepo |
