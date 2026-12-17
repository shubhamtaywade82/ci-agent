// Every github/codeql-action step must use the same commit. A split bump (init on
// one version, analyze on another) fails analysis with "Loaded a configuration
// file for version X, but running version Y".

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(process.cwd(), ".github/workflows");

function codeqlRefs(): string[] {
  const refs: string[] = [];
  for (const name of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const match of readFileSync(join(dir, name), "utf8").matchAll(/uses:\s*github\/codeql-action\/[\w-]+@(\S+)/g)) {
      if (match[1] !== undefined) refs.push(match[1]);
    }
  }
  return refs;
}

describe("CodeQL action pins", () => {
  it("uses one commit for every codeql-action step", () => {
    const refs = codeqlRefs();
    expect(refs.length).toBeGreaterThan(0);
    expect(new Set(refs).size).toBe(1);
  });

  it("groups codeql-action bumps in Dependabot", () => {
    const config = readFileSync(join(process.cwd(), ".github/dependabot.yml"), "utf8");
    expect(config).toMatch(/codeql-action:\s*\n\s*patterns:.*github\/codeql-action/);
  });
});
