/**
 * CLI wiring for the ported features: the review gate (before any model call), must-fix filing, the review
 * kind, and reported-issue repair. Offline: ports are overridden and the manifest is a temp file.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { run } from "../src/run.js";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryAuditStore } from "@nemesis-oss/ci-agent-core";
import type { CiProvider, LlmPort, RepoHost } from "@nemesis-oss/ci-agent-core";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "ci-agent-port-"));
  await mkdir(join(cwd, ".nemesis"), { recursive: true });
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function writeManifest(text: string): Promise<string> {
  const path = join(cwd, ".nemesis/ci-agent.yml");
  await writeFile(path, text, "utf8");
  return path;
}

const MANIFEST = `version: 1
enabled: true
modes:
  review:
    enabled: true
    autonomy: comment
    findingIssues:
      enabled: true
      cap: 3
      label: ai-review-finding
    gate:
      skipLabel: no-ai-review
      selfChecks:
        - advisory review
      waitSeconds: 0
  issueRepair:
    enabled: true
policy:
  allowPaths:
    - src/**
dataPolicy:
  classification: internal
  sendSourceToCloud: true
`;

const SHA = "a".repeat(40);

function prPayload(labels: string[] = []) {
  return JSON.stringify({
    pull_request: {
      number: 7,
      draft: false,
      head: { ref: "feat/x", sha: SHA, repo: { full_name: "acme/widget" } },
      base: { ref: "main", repo: { full_name: "acme/widget" } },
      labels: labels.map((name) => ({ name })),
    },
    repository: { default_branch: "main", full_name: "acme/widget" },
  });
}

/** A host where the PR is green, nothing was reviewed yet, and the recorded calls are visible. */
function reviewHost(options: { labels?: string[]; created: string[] }): RepoHost {
  const pr = {
    number: 7,
    title: "feat: x",
    body: "",
    state: "open" as const,
    draft: false,
    headRefName: "feat/x",
    headSha: SHA,
    headRepoFullName: "acme/widget",
    baseRefName: "main",
    labels: options.labels ?? [],
    changedLines: 10,
  };
  const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
  return {
    async getPullRequest() {
      return pr;
    },
    async getDiff() {
      return diff;
    },
    async getFile() {
      return "";
    },
    async listPullRequestsForSha() {
      return [];
    },
    async createBranch() {},
    async putFile() {},
    async createPullRequest() {
      return { number: 1, htmlUrl: "u" };
    },
    async postReview() {},
    async createIssue(input) {
      options.created.push(input.title);
    },
    async findMarkerComment() {
      return null;
    },
    async updateComment() {},
    async createComment() {
      return 1;
    },
    async listCheckRuns() {
      return [{ name: "verify", status: "completed", conclusion: "success" }];
    },
    async listReviewBodies() {
      return [];
    },
    async listIssues() {
      return [];
    },
    async ensureLabel() {},
    async listIssueComments() {
      return [];
    },
    async createIssueComment() {
      return 2;
    },
    async updateIssueComment() {},
    async listOpenPullRequestHeads() {
      return [];
    },
    async getDefaultBranch() {
      return "main";
    },
    async getBranchHeadSha() {
      return "base-sha";
    },
    async commitFiles() {
      return "commit-sha";
    },
  };
}

const ci: CiProvider = {
  async getRun() {
    return { id: 1, name: "ci", conclusion: "success", headSha: SHA, headBranch: "feat/x", htmlUrl: "u" };
  },
  async getFailedLogs() {
    return "";
  },
};

describe("run — review gate and must-fix filing", () => {
  it("skips a PR carrying the skip label, before any model call", async () => {
    const configPath = await writeManifest(MANIFEST);
    let calls = 0;
    const llm: LlmPort = {
      async structured() {
        calls += 1;
        return { findings: [], summary: "clean" } as never;
      },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: { llm, host: reviewHost({ labels: ["no-ai-review"], created: [] }), ci, audit: new InMemoryAuditStore(), payload: prPayload() },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("skipped");
    expect(r.reason).toContain("skip-label");
    expect(calls).toBe(0);
  });

  it("skips when no other check has run on the head yet", async () => {
    const configPath = await writeManifest(MANIFEST);
    const host = reviewHost({ created: [] });
    host.listCheckRuns = async () => [];
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: {
        llm: { async structured() { throw new Error("must not be reached"); } },
        host,
        ci,
        audit: new InMemoryAuditStore(),
        payload: prPayload(),
      },
      stdout: () => {},
    });
    expect(r.outcome).toBe("skipped");
    expect(r.reason).toContain("no-checks");
  });

  it("files must-fix findings as issues when enabled, and the review still succeeds", async () => {
    const configPath = await writeManifest(MANIFEST);
    const created: string[] = [];
    const llm: LlmPort = {
      async structured() {
        return {
          findings: [
            { path: "src/a.ts", line: 1, severity: "major", kind: "must-fix", message: "Null dereference on empty input." },
            { path: "src/a.ts", line: 1, severity: "minor", kind: "advice", message: "Consider a name." },
          ],
          summary: "two",
        } as never;
      },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: { llm, host: reviewHost({ created }), ci, audit: new InMemoryAuditStore(), payload: prPayload() },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(created).toEqual(["[ai-review] Null dereference on empty input."]);
  });

  it("refuses an unknown review kind as a configuration error, never a default", async () => {
    const configPath = await writeManifest(MANIFEST);
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", REVIEW_KIND: "bogus" },
      configPath,
      overrides: {
        llm: { async structured() { return { findings: [], summary: "" } as never; } },
        host: reviewHost({ created: [] }),
        ci,
        audit: new InMemoryAuditStore(),
        payload: prPayload(),
      },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(2);
    expect(r.outcome).toBe("config-error");
  });
});

describe("run — reported-issue repair mode", () => {
  it("runs when the schedule selects it, and is idle with no open issues", async () => {
    const configPath = await writeManifest(MANIFEST);
    const r = await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", CI_AGENT_MODE: "issue-repair" },
      configPath,
      overrides: {
        llm: { async structured() { throw new Error("must not be reached"); } },
        host: reviewHost({ created: [] }),
        ci,
        audit: new InMemoryAuditStore(),
        payload: JSON.stringify({ repository: { default_branch: "main", full_name: "acme/widget" } }),
      },
      stdout: () => {},
    });
    expect(r.mode).toBe("issue-repair");
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("idle");
  });

  it("does nothing when the manifest leaves the mode disabled", async () => {
    const configPath = await writeManifest(MANIFEST.replace("  issueRepair:\n    enabled: true", "  issueRepair:\n    enabled: false"));
    const r = await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", CI_AGENT_MODE: "issue-repair" },
      configPath,
      overrides: {
        llm: { async structured() { throw new Error("must not be reached"); } },
        host: reviewHost({ created: [] }),
        ci,
        audit: new InMemoryAuditStore(),
        payload: JSON.stringify({ repository: { default_branch: "main", full_name: "acme/widget" } }),
      },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("skipped");
  });
});

describe("run — a personal token cannot run the repair", () => {
  it("refuses the repair as a configuration error, before any issue is touched", async () => {
    const configPath = await writeManifest(MANIFEST);
    const host = { ...reviewHost({ created: [] }), tokenIsUser: async () => true };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", CI_AGENT_MODE: "issue-repair" },
      configPath,
      overrides: {
        llm: { async structured() { throw new Error("must not be reached"); } },
        host: host as RepoHost,
        ci,
        audit: new InMemoryAuditStore(),
        payload: JSON.stringify({ repository: { default_branch: "main", full_name: "acme/widget" } }),
      },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(2);
    expect(r.reason).toBe("personal token");
  });
});
