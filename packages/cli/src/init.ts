/**
 * ci-agent init — safe first-run manifest generation (plan section C4, ticket CI-004).
 *
 * Scans the working directory for toolchain markers (file NAMES only, never
 * content), generates a conservative `.nemesis/ci-agent.yml`, and reports the
 * exact permissions, secrets and variables each mode needs.
 *
 * Guarantees:
 *   - idempotent: an existing manifest is never overwritten without --force
 *   - --force backs up the previous manifest to <path>.bak before writing
 *   - --stdout prints the manifest and never writes anything
 *   - nothing outside the manifest path is created or modified: no branch
 *     protection, no repository secrets, no workflow files
 *
 * Detection reuses the shared toolchain registry
 * (`@nemesis-oss/ci-agent-toolchains`) so `init` proposes exactly the commands
 * the agent itself would detect — no second opinion to drift.
 */

import { access, mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { parseManifest } from "@nemesis-oss/ci-agent-core";
import { detectToolchain } from "@nemesis-oss/ci-agent-toolchains";
import type { AgentManifest, RepoSnapshot } from "@nemesis-oss/ci-agent-core";

export const DEFAULT_CONFIG_PATH = ".nemesis/ci-agent.yml";

export interface InitOptions {
  /** Directory to scan and write into. Default: process.cwd(). */
  cwd?: string;
  /** Manifest path relative to cwd. Default: .nemesis/ci-agent.yml */
  configPath?: string;
  /** Overwrite an existing manifest (after backing it up to <path>.bak). */
  force?: boolean;
  /** Print the manifest to stdout and never write. */
  stdout?: boolean;
}

export interface InitReport {
  ok: boolean;
  /** Failure reason when ok === false. */
  reason?: string;
  /** Whether a manifest file was written (false for --stdout / failures). */
  wrote: boolean;
  /** Absolute path of the manifest (written or that would be written). */
  configPath: string;
  /** Path of the backup when an existing manifest was replaced with --force. */
  backupPath?: string;
  /** Detected toolchain family, or null when nothing matched. */
  detectedAdapter: string | null;
  /** Detected commands, when a toolchain matched. */
  detectedCommands?: { install?: string; verify?: string[]; lint?: string };
  /** The generated YAML (present even when not written). */
  manifestText: string;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

const NESTED_MARKERS = [
  "config/routes.rb",
  "spec/spec_helper.rb",
  "test/test_helper.rb",
] as const;

/**
 * Root-level files, plus `packages/<pkg>/package.json` (monorepos) and
 * shallow Rails/Ruby structure markers. File names only — no content is read.
 */
async function scanMarkerPaths(cwd: string): Promise<string[]> {
  const root = await readdir(cwd, { withFileTypes: true });
  const paths = root.filter((e) => e.isFile()).map((e) => e.name);
  for (const marker of NESTED_MARKERS) {
    if (await fileExists(path.join(cwd, marker))) paths.push(marker);
  }
  if (root.some((e) => e.isDirectory() && e.name === "packages")) {
    try {
      const sub = await readdir(path.join(cwd, "packages"), { withFileTypes: true });
      for (const s of sub) {
        if (s.isFile()) paths.push(`packages/${s.name}`);
        if (s.isDirectory()) {
          try {
            const inner = await readdir(path.join(cwd, "packages", s.name), { withFileTypes: true });
            for (const f of inner) if (f.isFile()) paths.push(`packages/${s.name}/${f.name}`);
          } catch {
            // unreadable package directory — skip
          }
        }
      }
    } catch {
      // unreadable packages directory — root markers still work
    }
  }
  return paths;
}

function defaultAllowPaths(adapter: string | null): string[] {
  if (adapter === "ruby-bundler") {
    return ["app/**", "lib/**", "spec/**", "test/**", "docs/**"];
  }
  return ["src/**", "lib/**", "packages/**", "test/**", "tests/**"];
}

/** Conservative manifest shape for generation. All values must survive parseManifest(). */
function buildManifest(cwd: string, adapter: string | null, commands: { install?: string; verify?: string[]; lint?: string } | null, monorepo: boolean): Record<string, unknown> {
  const name = path.basename(path.resolve(cwd)) || "repository";
  return {
    version: 1,
    enabled: true,
    project: {
      name,
      type: adapter ?? "auto",
      monorepo,
    },
    toolchain: {
      adapter: adapter ?? "auto",
      commands: commands ?? {},
    },
    modes: {
      review: {
        enabled: true,
        autonomy: "comment",
        maxChunks: 6,
        maxInputTokens: 30000,
      },
      fix: {
        enabled: true,
        autonomy: "draft-pr",
        optInLabel: "nemesis:autofix",
        maxAttempts: 2,
        maxFiles: 5,
        maxFileBytes: 60000,
        minConfidence: "medium",
      },
      scan: {
        enabled: true,
        schedule: "weekly",
        autonomy: "issue",
      },
    },
    policy: {
      autoMerge: false,
      requireHumanApproval: true,
      allowPaths: defaultAllowPaths(adapter),
      denyPaths: [
        ".github/**",
        "**/*.lock",
        "**/package-lock.json",
        "**/pnpm-lock.yaml",
        "**/yarn.lock",
        "**/.env*",
        "**/*secret*",
        "**/credentials*",
        "**/migrations/**",
      ],
    },
    dataPolicy: {
      // Conservative start: source sharing OFF until a human opts in
      // (plan C5 invariant 6: disabled by default for internal/private code).
      classification: "internal",
      sendSourceToCloud: false,
      redactPaths: ["**/.env*", "**/*secret*", "**/credentials*"],
    },
    llm: {
      provider: "ollama-cloud",
      hostEnv: "OLLAMA_HOST",
      apiKeyEnv: "OLLAMA_API_KEY",
      modelEnv: "OLLAMA_MODEL",
    },
    audit: {
      format: "jsonl",
      uploadArtifact: true,
    },
  };
}

/** Generate (and by default write) a conservative manifest. Never throws. */
export async function initManifest(opts: InitOptions = {}): Promise<InitReport> {
  const cwd = opts.cwd ?? process.cwd();
  const rel = opts.configPath ?? DEFAULT_CONFIG_PATH;
  const target = path.resolve(cwd, rel);

  const base: InitReport = {
    ok: false,
    wrote: false,
    configPath: target,
    detectedAdapter: null,
    manifestText: "",
  };

  let paths: string[];
  try {
    paths = await scanMarkerPaths(cwd);
  } catch (err) {
    return { ...base, reason: `cannot read the working directory: ${String(err)}` };
  }

  const snapshot: RepoSnapshot = { repo: "local", defaultBranch: "main", sha: "", paths };
  const detected = detectToolchain(snapshot);

  const monorepo =
    paths.includes("pnpm-workspace.yaml") ||
    paths.includes("lerna.json") ||
    paths.includes("turbo.json") ||
    paths.some((p) => p.startsWith("packages/") && p.endsWith("package.json"));

  const manifest = buildManifest(
    cwd,
    detected ? detected.adapter : null,
    detected ? (detected.commands as { install?: string; verify?: string[]; lint?: string }) : null,
    monorepo,
  );

  // Round-trip: what we generate must itself pass the strict parser. If it
  // does not, the bug is ours — refuse to write a manifest the agent rejects.
  let validated: AgentManifest;
  try {
    validated = parseManifest(manifest);
  } catch (err) {
    return { ...base, reason: `generated manifest failed validation (bug in init): ${String(err)}` };
  }
  void validated;

  const manifestText = stringify(manifest);

  if (opts.stdout) {
    return {
      ...base,
      ok: true,
      detectedAdapter: detected ? detected.adapter : null,
      detectedCommands: detected
        ? (detected.commands as { install?: string; verify?: string[]; lint?: string })
        : undefined,
      manifestText,
    };
  }

  const exists = await fileExists(target);
  if (exists && !opts.force) {
    return {
      ...base,
      reason: `${rel} already exists; re-run with --force to replace it (the current file is kept as backup)`,
    };
  }

  try {
    await mkdir(path.dirname(target), { recursive: true });
    let backupPath: string | undefined;
    if (exists) {
      backupPath = `${target}.bak`;
      await rename(target, backupPath);
    }
    await writeFile(target, `${manifestText}\n`, "utf8");
    return {
      ...base,
      ok: true,
      wrote: true,
      backupPath,
      detectedAdapter: detected ? detected.adapter : null,
      detectedCommands: detected
        ? (detected.commands as { install?: string; verify?: string[]; lint?: string })
        : undefined,
      manifestText,
    };
  } catch (err) {
    return { ...base, reason: `cannot write ${rel}: ${String(err)}` };
  }
}

/** The guidance `ci-agent init` prints after generating a manifest. */
export function initGuidance(report: InitReport): string[] {
  const lines: string[] = [];
  if (report.detectedAdapter) {
    lines.push(`toolchain detected: ${report.detectedAdapter} — verify commands proposed: ${
      (report.detectedCommands?.verify ?? []).join(" && ")
    }`);
    lines.push("adjust toolchain.commands in the manifest if your project verifies differently");
  } else {
    lines.push("no toolchain detected — set toolchain.adapter and toolchain.commands.verify yourself before enabling fix mode");
  }
  lines.push("required secrets/variables: OLLAMA_API_KEY (secret) and OLLAMA_MODEL (variable) for any model-backed mode");
  lines.push("mode safety: review is COMMENT-only and safe with GITHUB_TOKEN; scan files issues; fix additionally requires a GitHub App installation token and the opt-in label");
  lines.push("next: ci-agent validate && ci-agent doctor, then wire the Action from a trusted (default-branch) workflow");
  lines.push("init changes nothing else: no branch protection, no repository secrets, no workflow files were touched");
  return lines;
}
