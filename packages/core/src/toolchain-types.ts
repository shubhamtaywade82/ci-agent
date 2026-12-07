// ---------------------------------------------------------------------------
// Project profile / toolchain
// ---------------------------------------------------------------------------

export type PackageManagerFamily =
  | "node-npm"
  | "node-pnpm"
  | "node-yarn"
  | "bun"
  | "python-uv"
  | "python-poetry"
  | "python-pip"
  | "go"
  | "rust"
  | "jvm-maven"
  | "jvm-gradle"
  | "dotnet"
  | "ruby-bundler"
  | "docker"
  | "terraform"
  | "generic-make"
  | "unknown";

export interface ToolchainCommands {
  install?: string;
  verify: string[];
  lint?: string;
  formatCheck?: string;
}

export interface ProjectProfile {
  /** Adapter id, e.g. `node-npm`. */
  adapter: PackageManagerFamily;
  /** Resolved commands; empty verify means the adapter could not detect. */
  commands: ToolchainCommands;
  /** Root-relative paths of workspace package roots (monorepo support). */
  packageRoots: string[];
}

/** Immutable snapshot of repository facts the agent may use. */
export interface RepoSnapshot {
  repo: string;
  defaultBranch: string;
  sha: string;
  /** Paths present at the snapshot (root-relative, POSIX separators). */
  paths: string[];
}

