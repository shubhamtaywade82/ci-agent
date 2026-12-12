// NEMESIS T1.3 — CI parity.
//
// CI must run the same verification commands as the full local release
// validation. The comparison is mechanical: expand `verify:release` from
// package.json, extract the `run:` commands from the verify workflow,
// expand any `npm run <script>` that CI invokes, and compare the resulting
// command sets. Any missing or extra command fails.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const workflow = readFileSync(join(root, ".github/workflows/verify.yml"), "utf8");

/** Commands that install dependencies are setup, not verification. */
const SETUP = /^npm (ci|install|i)(\s|$)/;

function workflowRunSteps(yaml: string): string[] {
  const steps: string[] = [];
  const lines = yaml.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i]?.match(/^\s*-?\s*run:\s*(.*)$/);
    if (!match) continue;
    const value = match[1]?.trim() ?? "";
    if (value === "|" || value === ">" || value === "|-" || value === ">-") {
      const baseIndent = (lines[i]?.match(/^\s*/)?.[0].length ?? 0) + 2;
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j] ?? "";
        if (line.trim() === "") continue;
        if ((line.match(/^\s*/)?.[0].length ?? 0) < baseIndent) break;
        steps.push(line.trim());
      }
    } else if (value !== "") {
      steps.push(value.replace(/^["']|["']$/g, ""));
    }
  }
  return steps;
}

/** One level of npm-script expansion; enough to compare command sets. */
function expandScript(name: string): string[] {
  const script = packageJson.scripts[name];
  if (script === undefined) throw new Error(`package.json has no script ${name}`);
  const commands: string[] = [];
  for (const part of script.split("&&").map((s) => s.trim()).filter(Boolean)) {
    const run = part.match(/^npm run ([\w:-]+)/);
    if (run?.[1] !== undefined) {
      commands.push(`run:${run[1]}`);
    } else if (/^npm (test|t)$/.test(part)) {
      commands.push("run:test");
    } else {
      commands.push(part);
    }
  }
  return commands;
}

function verificationCommands(steps: readonly string[]): string[] {
  const commands: string[] = [];
  for (const step of steps) {
    if (SETUP.test(step)) continue;
    const run = step.match(/^npm run ([\w:-]+)/);
    if (run?.[1] === "verify:release") {
      commands.push(...expandScript(run[1]));
    } else if (run?.[1] !== undefined) {
      commands.push(`run:${run[1]}`);
    } else if (/^npm (test|t)$/.test(step)) {
      commands.push("run:test");
    }
  }
  return [...new Set(commands)].sort();
}

describe("NEMESIS T1.3 — CI runs the full local release validation", () => {
  it("invokes the verify:release script itself", () => {
    const steps = workflowRunSteps(workflow);
    expect(steps.some((step) => /^npm run verify:release(\s|$)/.test(step))).toBe(true);
  });

  it("runs exactly the commands verify:release expands to", () => {
    const local = [...new Set(expandScript("verify:release"))].sort();
    const ci = verificationCommands(workflowRunSteps(workflow));
    expect(ci).toEqual(local);
  });

  it("keeps lint, build, test, and pack:check in the release bar", () => {
    const release = expandScript("verify:release");
    expect(release).toEqual(
      expect.arrayContaining(["run:lint", "run:build", "run:test", "run:pack:check"]),
    );
  });
});
