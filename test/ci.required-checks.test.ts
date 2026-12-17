// The required status checks (`verify`, `bundle`) must report on every PR head,
// including heads pushed by Dependabot's bundle commit-back and by release-please.
//
// A push made with GITHUB_TOKEN starts no workflow, and a path-filtered trigger
// skips PRs that touch none of its paths. Either one leaves a required check
// that never reports, and the PR can never merge. The fix must not widen what
// PR code can do: the PR check is read-only, and only a job that runs on a push
// to main and runs no repository code may start other workflows (release-please
// publishes to npm on dispatch). These checks are mechanical, on the workflow
// text, so a later edit that breaks either rule fails here.

import { readdirSync, readFileSync } from "node:fs";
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

function jobIds(yaml: string): string[] {
  const lines = yaml.split("\n");
  const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  return lines
    .slice(jobsAt + 1)
    .map((line) => line.match(/^ {2}([\w-]+):\s*$/)?.[1])
    .filter((id): id is string => id !== undefined);
}

function topLevel(yaml: string): string {
  return yaml
    .slice(0, yaml.indexOf("\njobs:"))
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

const bundle = read("action-bundle.yml");
const verify = read("verify.yml");
const release = read("release-please.yml");
const workflows = readdirSync(join(root, ".github/workflows"))
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name): [string, string] => [name, read(name)]);

describe("required checks report on every PR head", () => {
  it("runs `bundle` on every pull_request and push, with no path filter", () => {
    const on = triggers(bundle);
    for (const event of ["pull_request", "push"]) {
      expect(on.has(event)).toBe(true);
      expect(on.get(event)?.some((line) => /^(paths|paths-ignore|branches-ignore):/.test(line))).toBe(false);
    }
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

  it("does not mark the commit-back [skip ci]", () => {
    expect(bundle).not.toMatch(/\[skip ci\]|\[ci skip\]/i);
  });

  it("starts the required checks on same-repo PR heads that have none, after each push to main", () => {
    const checks = job(release, "pr-checks");
    expect(checks).toMatch(/github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
    expect(checks).toMatch(/\.head\.repo\.full_name == env\.GITHUB_REPOSITORY/);
    expect(checks).toMatch(/check-runs\?check_name=/);
    expect(checks).toMatch(/gh workflow run verify\.yml/);
    expect(checks).toMatch(/gh workflow run action-bundle\.yml/);
  });
});

describe("the PR check is read-only", () => {
  it("`bundle` holds contents: read only, keeps no git credentials and reads no secrets", () => {
    const text = job(bundle, "bundle");
    expect(text).toMatch(/permissions:\s*\n\s*contents: read\s*\n/);
    expect(text).not.toMatch(/:\s*write/);
    expect(text).toMatch(/persist-credentials: false/);
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/git push|gh workflow run/);
  });

  it("only the push-only `rebuild` job commits back, and never on a pull request", () => {
    const writers = jobIds(bundle).filter((id) => /contents:\s*write/.test(job(bundle, id)));
    expect(writers).toEqual(["rebuild"]);
    const text = job(bundle, "rebuild");
    expect(text).toMatch(/if: github\.event_name == 'push' && github\.ref_name != github\.event\.repository\.default_branch/);
    expect(text).not.toMatch(/secrets\.|gh workflow run/);
    expect(topLevel(bundle)).toMatch(/permissions:\s*\n\s*contents: read/);
  });

  it("no workflow uses pull_request_target", () => {
    for (const [, yaml] of workflows) expect(triggers(yaml).has("pull_request_target")).toBe(false);
  });
});

// actions: write can start release-please.yml, which publishes to npm. Only one job
// in the repository may hold it: one that runs on a push to main and runs no
// repository code and no third-party action.
describe("only the main-push release job may start workflows", () => {
  it("pr-checks in release-please.yml is the only holder of actions: write", () => {
    const holders = workflows.flatMap(([name, yaml]) => [
      ...(/actions:\s*write/.test(topLevel(yaml)) ? [`${name}:<top level>`] : []),
      ...jobIds(yaml)
        .filter((id) => /actions:\s*write/.test(job(yaml, id)))
        .map((id) => `${name}:${id}`),
    ]);
    expect(holders).toEqual(["release-please.yml:pr-checks"]);
  });

  it("release-please.yml runs only on pushes to main and manual dispatch", () => {
    const on = triggers(release);
    expect([...on.keys()].sort()).toEqual(["push", "workflow_dispatch"]);
    expect(on.get("push")).toEqual(["branches: [main]"]);
  });

  it("the job holding actions: write runs no checkout, npm or action", () => {
    const text = job(release, "pr-checks");
    expect(text).not.toMatch(/uses:/);
    expect(text).not.toMatch(/\bnpm\b|\bnode\b/);
  });
});
