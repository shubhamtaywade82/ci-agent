/**
 * Scan evidence collection tests — real child processes, fully offline:
 * commands are `node -e` scripts, so the executor's success/failure/
 * timeout/redaction/env paths are exercised end-to-end without a network
 * or a GitHub API.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  splitCommandLine,
  buildScanEnv,
  classifyFindingSource,
  findingsFromCommandResults,
  collectScanEvidence,
  MAX_VERIFY_COMMANDS,
} from "../src/scan-evidence.js";
import type { ProjectProfile } from "../src/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "ci-agent-scan-ev-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("splitCommandLine", () => {
  it("splits a plain command line shell-free", () => {
    expect(splitCommandLine("npm run typecheck")).toEqual(["npm", "run", "typecheck"]);
  });

  it("groups quoted arguments containing spaces", () => {
    expect(splitCommandLine('node -e "console.log(1 2)"')).toEqual(["node", "-e", "console.log(1 2)"]);
  });

  it("refuses unbalanced quotes instead of guessing", () => {
    expect(splitCommandLine('echo "oops')).toBeNull();
  });

  it("refuses empty lines", () => {
    expect(splitCommandLine("   ")).toBeNull();
    expect(splitCommandLine("")).toBeNull();
  });
});

describe("buildScanEnv", () => {
  it("keeps only PATH/HOME/TMPDIR plus CI and the passEnv allowlist", () => {
    const env = buildScanEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMPDIR: "/tmp",
        OLLAMA_API_KEY: "sk-should-never-leak",
        GITHUB_TOKEN: "ghp_should_never_leak",
        MY_TOOL_VAR: "yes",
      },
      ["MY_TOOL_VAR"],
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/runner");
    expect(env.TMPDIR).toBe("/tmp");
    expect(env.CI).toBe("true");
    expect(env.MY_TOOL_VAR).toBe("yes");
    expect(env.OLLAMA_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("drops empty values so a passEnv name cannot smuggle an empty secret", () => {
    const env = buildScanEnv({ PATH: "/usr/bin", MY_TOOL_VAR: "" }, ["MY_TOOL_VAR"]);
    expect("MY_TOOL_VAR" in env).toBe(false);
  });
});

describe("classifyFindingSource", () => {
  it("maps commands to deterministic collectors", () => {
    expect(classifyFindingSource("npm test")).toBe("test");
    expect(classifyFindingSource("npm run test:ci")).toBe("test");
    expect(classifyFindingSource("npm run lint")).toBe("lint");
    expect(classifyFindingSource("npm run typecheck")).toBe("typecheck");
    expect(classifyFindingSource("npm run build")).toBe("ci");
    expect(classifyFindingSource("npm ci")).toBe("ci");
  });
});

describe("findingsFromCommandResults", () => {
  it("returns no findings for green commands", () => {
    expect(findingsFromCommandResults("acme/widget", [{ command: "npm test", exitCode: 0, output: "ok" }])).toEqual([]);
  });

  it("derives a stable fingerprint per repo+command+exit+carrier", () => {
    const results = [{ command: "npm test", exitCode: 1, output: "AssertionError: expected 5 to be 3" }];
    const a = findingsFromCommandResults("acme/widget", results);
    const b = findingsFromCommandResults("acme/widget", results);
    expect(a).toHaveLength(1);
    expect(a[0]!.fingerprint).toBe(b[0]!.fingerprint);
    expect(a[0]!.source).toBe("test");
    expect(a[0]!.severity).toBe("major");
    expect(a[0]!.message).toContain("exited 1");
    expect(a[0]!.message).toContain("AssertionError");
  });

  it("treats a lint failure as minor and a timeout as major", () => {
    const [lint] = findingsFromCommandResults("r", [{ command: "npm run lint", exitCode: 1, output: "Lint problems" }]);
    expect(lint?.severity).toBe("minor");
    const [timeout] = findingsFromCommandResults("r", [{ command: "npm run build", exitCode: null, output: "" }]);
    expect(timeout?.severity).toBe("major");
    expect(timeout?.message).toContain("without a code");
  });
});

describe("collectScanEvidence", () => {
  function profile(over: Partial<ProjectProfile["commands"]> = {}): ProjectProfile {
    return {
      adapter: "node-npm",
      commands: { verify: [], ...over },
      packageRoots: [],
    };
  }

  it("records green commands with zero findings", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ verify: ['node -e "process.exit(0)"'] }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands).toHaveLength(1);
    expect(evidence.commands[0]!.exitCode).toBe(0);
    expect(evidence.findings).toEqual([]);
  });

  it("captures a failing verify command as a redacted finding", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ verify: ['node -e "console.error(\'Error: boom\'); process.exit(2)"'] }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands[0]!.exitCode).toBe(2);
    expect(evidence.findings).toHaveLength(1);
    expect(evidence.findings[0]!.source).toBe("ci");
    expect(evidence.findings[0]!.message).toContain("Error: boom");
  });

  it("a failed install skips verify and lint and is itself a finding", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ install: 'node -e "process.exit(3)"', verify: ['node -e "throw new Error(\'must not run\')"'], lint: "node -e never" }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands).toHaveLength(1);
    expect(evidence.commands[0]!.exitCode).toBe(3);
    expect(evidence.findings).toHaveLength(1);
  });

  it("records a timeout with a null exit code and a finding", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ verify: ['node -e "setTimeout(() => {}, 30_000)"'] }),
      cwd,
      timeoutMs: 400,
      passEnv: [],
    });
    expect(evidence.commands[0]!.exitCode).toBeNull();
    expect(evidence.commands[0]!.output).toContain("timeout");
    expect(evidence.findings).toHaveLength(1);
    expect(evidence.findings[0]!.severity).toBe("major");
  }, 15_000);

  it("caps the number of verify commands", async () => {
    const many = Array.from({ length: MAX_VERIFY_COMMANDS + 5 }, (_, i) => `node -e "process.exit(0)" ${i}`);
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ verify: many }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands).toHaveLength(MAX_VERIFY_COMMANDS);
  });

  it("records an invalid command line instead of executing through a shell", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({ verify: ['echo "unbalanced'] }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands[0]!.exitCode).toBeNull();
    expect(evidence.commands[0]!.output).toContain("invalid command line");
    expect(evidence.findings).toHaveLength(1);
  });

  it("redacts token shapes from captured output", async () => {
    const evidence = await collectScanEvidence({
      repo: "acme/widget",
      sha: "abc123",
      profile: profile({
        verify: ['node -e "console.error(\'Bearer ABCDEFGHIJKLMNOP1234\'); process.exit(1)"'],
      }),
      cwd,
      timeoutMs: 10_000,
      passEnv: [],
    });
    expect(evidence.commands[0]!.output).not.toContain("Bearer ABCDEFGHIJKLMNOP1234");
    expect(evidence.findings[0]!.message).toContain("[REDACTED]");
  });
});
