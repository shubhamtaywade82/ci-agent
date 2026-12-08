/**
 * `ci-agent init` tests — offline, temp directories, no network.
 * Covers the CI-004 contract: detection via the shared registry, conservative
 * defaults, idempotence, --force backup and --stdout non-writing.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseManifest } from "@nemesis-oss/ci-agent-core";
import { initManifest, initGuidance } from "../src/init.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "ci-agent-init-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const MANIFEST_PATH = ".nemesis/ci-agent.yml";

describe("initManifest — detection", () => {
  it("detects node-npm from package.json + package-lock.json and proposes its verify commands", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "package-lock.json"), "{}\n");
    const r = await initManifest({ cwd });
    expect(r.ok).toBe(true);
    expect(r.wrote).toBe(true);
    expect(r.detectedAdapter).toBe("node-npm");
    expect(r.detectedCommands?.install).toBe("npm ci");
    expect(r.detectedCommands?.verify).toContain("npm test");
  });

  it("detects pnpm, go and cargo markers", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "pnpm-lock.yaml"), "");
    await writeFile(join(cwd, "pnpm-workspace.yaml"), "");
    const pnpm = await initManifest({ cwd, stdout: true });
    expect(pnpm.detectedAdapter).toBe("node-pnpm");

    const go = join(await mkdtemp(join(tmpdir(), "ci-agent-init-")));
    try {
      await writeFile(join(go, "go.mod"), "module x\n");
      const rGo = await initManifest({ cwd: go, stdout: true });
      expect(rGo.detectedAdapter).toBe("go");
      expect(rGo.detectedCommands?.verify).toContain("go test ./...");
    } finally {
      await rm(go, { recursive: true, force: true });
    }

    const rust = join(await mkdtemp(join(tmpdir(), "ci-agent-init-")));
    try {
      await writeFile(join(rust, "Cargo.toml"), "[package]\n");
      const rRust = await initManifest({ cwd: rust, stdout: true });
      expect(rRust.detectedAdapter).toBe("rust");
    } finally {
      await rm(rust, { recursive: true, force: true });
    }
  });

  it("reports no detection without inventing commands", async () => {
    await writeFile(join(cwd, "README.md"), "hi\n");
    const r = await initManifest({ cwd, stdout: true });
    expect(r.ok).toBe(true);
    expect(r.detectedAdapter).toBeNull();
    const doc = parseYaml(r.manifestText);
    expect(doc.toolchain.adapter).toBe("auto");
    expect(doc.toolchain.commands).toEqual({});
  });

  it("marks npm-family workspaces as monorepo", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages: [\"packages/*\"]\n");
    await mkdir(join(cwd, "packages/core"), { recursive: true });
    await writeFile(join(cwd, "packages/core/package.json"), "{}\n");
    const r = await initManifest({ cwd, stdout: true });
    const doc = parseYaml(r.manifestText);
    expect(doc.project.monorepo).toBe(true);
  });

  it("detects Rails apps with frontend JS lockfiles and sets Rails allowPaths", async () => {
    await writeFile(join(cwd, "Gemfile"), "source 'https://rubygems.org'\n");
    await writeFile(join(cwd, "Gemfile.lock"), "");
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "package-lock.json"), "{}\n");
    await writeFile(join(cwd, ".rubocop.yml"), "");
    await mkdir(join(cwd, "config"), { recursive: true });
    await writeFile(join(cwd, "config/routes.rb"), "Rails.application.routes.draw {}\n");
    await mkdir(join(cwd, "spec"), { recursive: true });
    await writeFile(join(cwd, "spec/spec_helper.rb"), "");
    const r = await initManifest({ cwd, stdout: true });
    expect(r.ok).toBe(true);
    expect(r.detectedAdapter).toBe("ruby-bundler");
    expect(r.detectedCommands?.verify).toContain("bundle exec rspec");
    expect(r.detectedCommands?.lint).toBe("bundle exec rubocop");
    const doc = parseYaml(r.manifestText);
    expect(doc.policy.allowPaths).toContain("app/**");
    expect(doc.policy.allowPaths).toContain("spec/**");
    expect(doc.policy.allowPaths).toContain("test/**");
    const validated = parseManifest(doc);
    expect(validated.toolchain.adapter).toBe("ruby-bundler");
  });
});

describe("initManifest — generated manifest is conservative and valid", () => {
  it("round-trips through parseManifest (the agent must accept what init writes)", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "package-lock.json"), "{}\n");
    const r = await initManifest({ cwd });
    expect(r.ok).toBe(true);
    const doc = parseYaml(await readFile(join(cwd, MANIFEST_PATH), "utf8"));
    const manifest = parseManifest(doc);
    expect(manifest.version).toBe(1);
    expect(manifest.toolchain.adapter).toBe("node-npm");
    expect(manifest.modes.review.autonomy).toBe("comment");
    expect(manifest.policy.autoMerge).toBe(false);
  });

  it("generates source sharing OFF by default (plan C5 invariant 6)", async () => {
    await writeFile(join(cwd, "go.mod"), "module x\n");
    const r = await initManifest({ cwd, stdout: true });
    const doc = parseYaml(r.manifestText);
    expect(doc.dataPolicy.sendSourceToCloud).toBe(false);
    expect(doc.dataPolicy.classification).toBe("internal");
  });
});

describe("initManifest — idempotence and safety", () => {
  it("refuses to overwrite an existing manifest without --force", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    const first = await initManifest({ cwd });
    expect(first.ok).toBe(true);
    const second = await initManifest({ cwd });
    expect(second.ok).toBe(false);
    expect(second.wrote).toBe(false);
    expect(second.reason).toMatch(/already exists/);
  });

  it("keeps a user-edited manifest untouched on refusal", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await initManifest({ cwd });
    const text = await readFile(join(cwd, MANIFEST_PATH), "utf8");
    await writeFile(join(cwd, MANIFEST_PATH), text.replace("enabled: true", "enabled: false"));
    await initManifest({ cwd });
    const after = await readFile(join(cwd, MANIFEST_PATH), "utf8");
    expect(after).toContain("enabled: false");
  });

  it("backs up the previous manifest to .bak with --force", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    await writeFile(join(cwd, "package-lock.json"), "{}\n");
    await initManifest({ cwd });
    const forced = await initManifest({ cwd, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.backupPath).toBe(join(cwd, `${MANIFEST_PATH}.bak`));
    const nemesisDir = await readdir(join(cwd, ".nemesis"));
    expect(nemesisDir).toContain("ci-agent.yml.bak");
  });

  it("--stdout never writes anything", async () => {
    await writeFile(join(cwd, "package.json"), "{}\n");
    const r = await initManifest({ cwd, stdout: true });
    expect(r.ok).toBe(true);
    expect(r.wrote).toBe(false);
    expect(r.manifestText.length).toBeGreaterThan(0);
    const entries = await readdir(cwd);
    expect(entries).not.toContain(".nemesis");
  });
});

describe("initGuidance", () => {
  it("always states what was not touched and the next steps", () => {
    const lines = initGuidance({
      ok: true,
      wrote: true,
      configPath: "/x/.nemesis/ci-agent.yml",
      detectedAdapter: null,
      manifestText: "",
    });
    expect(lines.some((l) => l.includes("no branch protection"))).toBe(true);
    expect(lines.some((l) => l.includes("ci-agent validate"))).toBe(true);
  });
});
