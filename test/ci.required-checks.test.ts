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

const bundle = read("action-bundle.yml");
const verify = read("verify.yml");
const release = read("release-please.yml");

describe("required checks report on every PR head", () => {
  it("runs `bundle` on every pull_request, with no path filter", () => {
    const on = triggers(bundle);
    expect(on.has("pull_request")).toBe(true);
    expect(on.get("pull_request")?.some((line) => /^(paths|paths-ignore):/.test(line))).toBe(false);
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

  it("never commits from a pull_request run", () => {
    const commit = step(bundle, "Commit bundle, lockfile and legacy cleanup");
    expect(commit).toMatch(/github\.event_name != 'pull_request'/);
  });

  it("dispatches the required checks after pushing the rebuilt bundle", () => {
    const commit = step(bundle, "Commit bundle, lockfile and legacy cleanup");
    const push = commit.indexOf("git push");
    expect(push).toBeGreaterThan(-1);
    expect(commit.indexOf("gh workflow run verify.yml")).toBeGreaterThan(push);
    expect(commit.indexOf("gh workflow run action-bundle.yml")).toBeGreaterThan(push);
    expect(bundle).toMatch(/actions: write/);
  });

  it("does not mark the commit-back [skip ci]", () => {
    expect(bundle).not.toMatch(/\[skip ci\]|\[ci skip\]/i);
  });

  it("dispatches the required checks on the release-please PR", () => {
    const dispatch = step(release, "Run the required checks on the open release PR");
    expect(dispatch).toMatch(/gh workflow run verify\.yml/);
    expect(dispatch).toMatch(/gh workflow run action-bundle\.yml/);
    expect(dispatch).toMatch(/autorelease: pending/);
    expect(release).toMatch(/actions: write/);
  });
});
