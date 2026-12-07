/**
 * `ci-agent validate` tests — offline. Covers the CI-004 contract: the same
 * strict parseManifest the runtime uses, fail-closed errors (exit-2 class)
 * and advisory-only environment warnings.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifestFile, formatValidate } from "../src/validate.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "ci-agent-validate-"));
  await mkdir(join(cwd, ".nemesis"), { recursive: true });
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const VALID = `version: 1
enabled: true
modes:
  review:
    enabled: true
    autonomy: comment
  fix:
    enabled: true
    autonomy: draft-pr
  scan:
    enabled: true
    autonomy: issue
policy:
  allowPaths: ["src/**"]
dataPolicy:
  classification: public
  sendSourceToCloud: true
`;

describe("validateManifestFile", () => {
  it("accepts a valid manifest and returns the parsed policy", async () => {
    await writeFile(join(cwd, ".nemesis/ci-agent.yml"), VALID);
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.manifest?.modes.review.autonomy).toBe("comment");
  });

  it("fails closed when the manifest is missing", async () => {
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/not found.*ci-agent init/);
  });

  it("fails closed on YAML that does not parse", async () => {
    await writeFile(join(cwd, ".nemesis/ci-agent.yml"), "modes: [oops\n  - x");
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/does not parse/);
  });

  it("fails closed when manifest validation rejects the document", async () => {
    await writeFile(
      join(cwd, ".nemesis/ci-agent.yml"),
      `version: 1
enabled: true
policy:
  autoMerge: true
`,
    );
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/failed manifest validation/);
  });

  it("fails closed on an unsupported version", async () => {
    await writeFile(join(cwd, ".nemesis/ci-agent.yml"), "version: 2\n");
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/unsupported version/);
  });

  it("treats missing secrets as warnings, not failures", async () => {
    await writeFile(join(cwd, ".nemesis/ci-agent.yml"), VALID);
    // The test asserts the key is absent, so it must not inherit a key from the developer's shell.
    const saved = process.env.OLLAMA_API_KEY;
    try {
      delete process.env.OLLAMA_API_KEY;
      const r = await validateManifestFile({ cwd });
      expect(r.ok).toBe(true);
      expect(r.warnings.some((w) => w.includes("OLLAMA_API_KEY"))).toBe(true);
    } finally {
      if (saved !== undefined) process.env.OLLAMA_API_KEY = saved;
    }
  });

  it("names each mode with no model tag, and counts a per-mode tag as pinned", async () => {
    await writeFile(join(cwd, ".nemesis/ci-agent.yml"), VALID);
    const keys = ["OLLAMA_MODEL", "OLLAMA_MODEL_REVIEW", "OLLAMA_MODEL_FIX", "OLLAMA_MODEL_SCAN"] as const;
    const saved = keys.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of keys) delete process.env[k];
      process.env.OLLAMA_MODEL_REVIEW = "gpt-oss:120b";
      const r = await validateManifestFile({ cwd });
      const modelWarnings = r.warnings.filter((w) => w.startsWith("no model tag"));
      expect(modelWarnings).toEqual([
        "no model tag for fix, scan: set OLLAMA_MODEL or the per-mode variable (OLLAMA_MODEL_REVIEW / _FIX / _SCAN)",
      ]);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("warns when verify commands are empty (fix mode cannot verify)", async () => {
    await writeFile(
      join(cwd, ".nemesis/ci-agent.yml"),
      `version: 1
enabled: true
toolchain:
  adapter: auto
  commands:
    install: echo hi
`,
    );
    const r = await validateManifestFile({ cwd });
    expect(r.ok).toBe(true);
    expect(r.warnings.some((w) => w.includes("toolchain.commands.verify is empty"))).toBe(true);
  });

  it("honours a custom --config path", async () => {
    await writeFile(join(cwd, "custom.yml"), VALID);
    const r = await validateManifestFile({ cwd, configPath: "custom.yml" });
    expect(r.ok).toBe(true);
  });
});

describe("formatValidate", () => {
  it("renders success with warnings, and failure with errors", () => {
    const okLines = formatValidate({
      ok: true,
      configPath: ".nemesis/ci-agent.yml",
      errors: [],
      warnings: ["w1"],
      manifest: null,
    });
    expect(okLines[0].startsWith("✓")).toBe(true);
    expect(okLines).toContain("! w1");

    const badLines = formatValidate({
      ok: false,
      configPath: ".nemesis/ci-agent.yml",
      errors: ["e1"],
      warnings: [],
      manifest: null,
    });
    expect(badLines).toContain("✗ e1");
  });
});
