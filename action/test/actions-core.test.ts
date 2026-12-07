// The action core's input reader and failure contract. Input names follow the runner's export
// convention (INPUT_PR-NUMBER, not INPUT_PR_NUMBER). A failed step must exit non-zero, not only annotate.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getInput, setFailed, setOutput } from "../src/actions-core.js";

const CORE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "actions-core.ts");
const VARIABLES = ["INPUT_PR-NUMBER", "INPUT_PR_NUMBER", "INPUT_EMPTY"];

afterEach(() => {
  for (const name of VARIABLES) delete process.env[name];
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe("getInput", () => {
  it("reads a hyphenated input from the name the runner exports", () => {
    process.env["INPUT_PR-NUMBER"] = "170";
    expect(getInput("pr-number")).toBe("170");
  });

  it("does not read the underscore spelling the runner never exports", () => {
    process.env["INPUT_PR_NUMBER"] = "170";
    expect(getInput("pr-number")).toBe("");
  });

  it("returns the fallback for an absent or empty input", () => {
    process.env["INPUT_EMPTY"] = "";
    expect(getInput("empty", "fallback")).toBe("fallback");
    expect(getInput("absent")).toBe("");
  });
});

describe("setFailed", () => {
  it("writes an error annotation", () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    setFailed("review refused");
    expect(write).toHaveBeenCalledWith("::error::review refused\n");
  });

  it("makes the process exit non-zero, so the step fails", () => {
    // Run in a child process: the exit code is process-wide, and the test runner must keep its own.
    const script = `import(${JSON.stringify(CORE)}).then((m) => m.setFailed("refused"));`;
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    expect(child.status).toBe(1);
    expect(child.stdout).toContain("::error::refused");
  });
});

describe("setOutput", () => {
  it("appends a delimited value to the runner's output file, keeping multi-line text", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gh-output-"));
    process.env.GITHUB_OUTPUT = path.join(dir, "out");
    try {
      setOutput("reason", "line one\nline two");
      const written = readFileSync(process.env.GITHUB_OUTPUT, "utf8");
      expect(written).toMatch(/^reason<<ghadelim_[0-9a-f-]+\nline one\nline two\nghadelim_[0-9a-f-]+\n$/);
    } finally {
      delete process.env.GITHUB_OUTPUT;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints no deprecated ::set-output command, and does nothing without an output file", () => {
    delete process.env.GITHUB_OUTPUT;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    setOutput("verdict", "pass");
    expect(write).not.toHaveBeenCalled();
  });
});
