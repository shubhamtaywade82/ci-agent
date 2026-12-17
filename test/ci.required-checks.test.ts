// The required status checks (`verify`, `bundle`) must report on every PR head,
// including heads pushed by Dependabot's bundle commit-back and by release-please.
//
// A push made with GITHUB_TOKEN starts no workflow, and a path-filtered trigger
// skips PRs that touch none of its paths. Either one leaves a required check
// that never reports, and the PR can never merge. These checks are mechanical,
// on the workflow text, so a later edit that brings either back fails here.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (name: string): string =>
  readFileSync(join(root, ".github/workflows", name), "utf8");

/** The top-level `on:` block, one trigger name per key, with its own lines. */
function triggers(yaml: string): Map<string, string[]> {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  if (start < 0) throw new Error("workflow has no block-style on: key");
  const result = new Map<string, string[]>();
  let current: string | undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!line.startsWith(" ")) break;
    const key = line.match(/^ {2}([\w-]+):/);
    if (key?.[1] !== undefined) {
      current = key[1];
      result.set(current, []);
    } else if (current !== undefined) {
      result.get(current)?.push(line.trim());
    }
  }
  return result;
}

/** The text of one step, from its `- name:` line to the next step. */
function step(yaml: string, name: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named ${name}`);
  const indent = lines[start]?.match(/^\s*/)?.[0].length ?? 0;
  const body: string[] = [lines[start] ?? ""];
  for (const line of lines.slice(start + 1)) {
    const lineIndent = line.match(/^\s*/)?.[0].length ?? 0;
    if (line.trim() !== "" && lineIndent <= indent) break;
    body.push(line);
  }
  return body.join("\n");
}

/** The text of one job under `jobs:`, from its key to the next job. */
function job(yaml: string, id: string): string {
  const lines = yaml.split("\n");
  const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const start = lines.findIndex((line, i) => i > jobsAt && line === `  ${id}:`);
  if (jobsAt < 0 || start < 0) throw new Error(`no job ${id}`);
  const end = lines.findIndex((line, i) => i > start && /^ {2}[\w-]+:\s*$/.test(line));
  return lines
    .slice(start, end < 0 ? undefined : end)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

const bundle = read("action-bundle.yml");
const verify = read("verify.yml");
const release = read("release-please.yml");

describe("required checks report on every PR head", () => {
  it("runs `bundle` on every push, with no path filter", () => {
    const on = triggers(bundle);
    expect(on.has("push")).toBe(true);
    expect(on.get("push")?.some((line) => /^(paths|paths-ignore|branches-ignore):/.test(line))).toBe(false);
  });

  it("runs `verify` on every pull_request, with no path filter", () => {
    const on = triggers(verify);
    expect(on.has("pull_request")).toBe(true);
    expect(on.get("pull_request")?.some((line) => /^(paths|paths-ignore):/.test(line))).toBe(false);
  });

  it("lets both required workflows be dispatched", () => {
    expect(triggers(bundle).has("workflow_dispatch")).toBe(true);
    expect(triggers(verify).has("workflow_dispatch")).toBe(true);
  });

  it("starts the required checks after pushing the rebuilt bundle", () => {
    const commit = step(bundle, "Commit bundle, lockfile and legacy cleanup");
    expect(commit.indexOf("git push")).toBeGreaterThan(-1);
    expect(commit).toMatch(/pushed=true/);
    const redispatch = job(bundle, "redispatch");
    expect(redispatch).toMatch(/needs\.bundle\.outputs\.pushed == 'true'/);
    expect(redispatch).toMatch(/gh workflow run verify\.yml/);
    expect(redispatch).toMatch(/gh workflow run action-bundle\.yml/);
  });

  it("does not mark the commit-back [skip ci]", () => {
    expect(bundle).not.toMatch(/\[skip ci\]|\[ci skip\]/i);
  });

  it("starts the required checks on the release-please PR", () => {
    const checks = job(release, "release-pr-checks");
    expect(checks).toMatch(/gh workflow run verify\.yml/);
    expect(checks).toMatch(/gh workflow run action-bundle\.yml/);
    expect(checks).toMatch(/autorelease: pending/);
  });
});

// actions: write can start release-please.yml, which publishes to npm. It must sit
// only on jobs that run no repository code and no third-party action.
describe("actions: write stays away from code", () => {
  const holders: Array<[string, string, string]> = [
    ["action-bundle.yml", bundle, "redispatch"],
    ["release-please.yml", release, "release-pr-checks"],
  ];

  it.each(holders)("%s: only the code-free job holds actions: write", (_file, yaml, holder) => {
    const lines = yaml.split("\n");
    const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
    const ids = lines
      .slice(jobsAt + 1)
      .map((line) => line.match(/^ {2}([\w-]+):\s*$/)?.[1])
      .filter((id): id is string => id !== undefined);
    const writers = ids.filter((id) => /actions:\s*write/.test(job(yaml, id)));
    expect(writers).toEqual([holder]);
    const topLevel = yaml
      .slice(0, yaml.indexOf("\njobs:"))
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    expect(topLevel).not.toMatch(/actions:\s*write/);
  });

  it.each(holders)("%s: the job holding actions: write runs no checkout, npm or action", (_file, yaml, holder) => {
    const text = job(yaml, holder);
    expect(text).not.toMatch(/uses:/);
    expect(text).not.toMatch(/\bnpm\b|\bnode\b/);
  });
});
