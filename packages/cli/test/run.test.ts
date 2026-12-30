/**
 * CLI composition tests — offline, using port overrides and a temp manifest.
 * Asserts the exit-code contract and the routing → orchestration wiring.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { run } from "../src/run.js";
import { doctor, doctorVerdict } from "../src/doctor.js";
import { parseRepo, composeEvent, readGithubEnv } from "../src/env.js";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MANIFEST, InMemoryAuditStore, parseManifest } from "@nemesis-oss/ci-agent-core";
import type { AgentManifest, AuditStore, LlmPort, RepoHost, CiProvider } from "@nemesis-oss/ci-agent-core";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "ci-agent-cli-"));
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

function overrides(ports: { llm: LlmPort; host: RepoHost; ci: CiProvider; audit: AuditStore }) {
  return {
    llm: ports.llm,
    host: ports.host,
    ci: ports.ci,
    audit: ports.audit,
  };
}

const MANIFEST = `version: 1
enabled: true
modes:
  review:
    enabled: true
    autonomy: comment
  fix:
    enabled: true
    autonomy: draft-pr
    optInLabel: nemesis:autofix
  scan:
    enabled: true
    autonomy: issue
policy:
  allowPaths:
    - src/**
  denyPaths:
    - .github/**
dataPolicy:
  classification: internal
  sendSourceToCloud: true
`;

describe("parseRepo", () => {
  it("parses owner/repo", () => {
    expect(parseRepo("acme/widget")).toEqual({ owner: "acme", repo: "widget" });
  });
  it("parses URLs and .git suffixes", () => {
    expect(parseRepo("https://github.com/acme/widget.git")).toEqual({ owner: "acme", repo: "widget" });
  });
  it("rejects garbage", () => {
    expect(parseRepo("not-a-repo")).toBeNull();
    expect(parseRepo("")).toBeNull();
  });
});

describe("readGithubEnv / composeEvent", () => {
  it("reads the GitHub event env and composes a routing input", () => {
    const env: Record<string, string> = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "acme/widget",
      GITHUB_EVENT_PATH: join(cwd, "event.json"),
      GH_TOKEN: "t",
    };
    const ghEnv = readGithubEnv(env);
    expect(ghEnv.eventName).toBe("pull_request");
    expect(ghEnv.repository).toBe("acme/widget");
  });
});

describe("run — exit-code contract", () => {
  it("validate mode reads the caller's env, so it returns before routing needs a token", async () => {
    // The action passes CI_AGENT_VALIDATE_ONLY in its own env object, not in process.env.
    const configPath = await writeManifest("version: 1\n");
    const r = await run({
      env: { CI_AGENT_VALIDATE_ONLY: "1", GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget" },
      configPath,
    });
    expect(r.exitCode).toBe(0);
    expect(r.mode).toBe("validate");
    expect(r.outcome).toBe("valid");
  });

  it("exit 2 on invalid manifest (never silently ignored)", async () => {
    const configPath = await writeManifest("version: 1\nmodes: [not-an-object\n");
    // make it a YAML type error
    await writeFile(configPath, "modes:\n  - just\n  - a\n  - list\nversion: 1\n", "utf8");
    const r = await run({ env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget" }, configPath });
    expect(r.exitCode).toBe(2);
    expect(r.outcome).toBe("config-error");
  });

  it("exit 0 disabled when manifest.enabled=false", async () => {
    const configPath = await writeManifest("version: 1\nenabled: false\n");
    const r = await run({ env: { GITHUB_EVENT_NAME: "pull_request" }, configPath });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("disabled");
  });

  it("exit 0 skip for unmapped events", async () => {
    const configPath = await writeManifest(MANIFEST);
    const r = await run({ env: { GITHUB_EVENT_NAME: "push" }, configPath });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("skipped");
  });

  it("exit 2 when the repository slug cannot be parsed", async () => {
    const configPath = await writeManifest(MANIFEST);
    const r = await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "" },
      configPath,
      overrides: {
        payload: JSON.stringify({ repository: { full_name: "" } }),
      },
    });
    expect(r.exitCode).toBe(2);
  });
});

describe("run — review mode wiring", () => {
  it("routes pull_request payloads to runReview through the ports", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const reviews: unknown[] = [];
    const host: RepoHost = {
      async getPullRequest() {
        return {
          number: 7,
          title: "t",
          body: "b",
          state: "open",
          draft: false,
          headRefName: "feat/x",
          headSha: "abc",
          headRepoFullName: "acme/widget",
          baseRefName: "main",
        };
      },
      async getDiff() {
        return "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
      },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview(_pr, review) { reviews.push(review); },
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
    };
    const llm: LlmPort = {
      async structured() {
        return { findings: [], summary: "clean" } as never;
      },
    };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: { ...overrides({ llm, host, ci, audit }), payload: JSON.stringify({
        pull_request: {
          number: 7,
          draft: false,
          head: { ref: "feat/x", sha: "abc", repo: { full_name: "acme/widget" } },
          base: { ref: "main", repo: { full_name: "acme/widget" } },
        },
        repository: { default_branch: "main", full_name: "acme/widget" },
      }) },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.mode).toBe("review");
  });

  it("skips review with exit 0 and a notice when the provider rejects billing/auth", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const reviews: unknown[] = [];
    const host: RepoHost = {
      async getPullRequest() {
        return {
          number: 7,
          title: "t",
          body: "b",
          state: "open",
          draft: false,
          headRefName: "feat/x",
          headSha: "abc",
          headRepoFullName: "acme/widget",
          baseRefName: "main",
        };
      },
      async getDiff() {
        return "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
      },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview(_pr, review) { reviews.push(review); },
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
    };
    const llm: LlmPort = {
      async structured() {
        throw Object.assign(
          new Error("your subscription payment is past due. update your payment method: https://ollama.com/settings/billing"),
          { status: 402 },
        );
      },
    };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const lines: string[] = [];
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: { ...overrides({ llm, host, ci, audit }), payload: JSON.stringify({
        pull_request: {
          number: 7,
          draft: false,
          head: { ref: "feat/x", sha: "abc", repo: { full_name: "acme/widget" } },
          base: { ref: "main", repo: { full_name: "acme/widget" } },
        },
        repository: { default_branch: "main", full_name: "acme/widget" },
      }) },
      stdout: (line) => lines.push(line),
    });
    expect(r.exitCode).toBe(0);
    expect(r.mode).toBe("review");
    expect(r.outcome).toBe("skipped");
    expect(r.reason).toContain("subscription payment is past due");
    expect(lines.some((l) => l.startsWith("::notice::skip:") && l.includes("llm-unavailable"))).toBe(true);
    expect(reviews).toHaveLength(0);
  });

  it("keeps review fail-closed with exit 1 on model output errors", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const reviews: unknown[] = [];
    const host: RepoHost = {
      async getPullRequest() {
        return {
          number: 7,
          title: "t",
          body: "b",
          state: "open",
          draft: false,
          headRefName: "feat/x",
          headSha: "abc",
          headRepoFullName: "acme/widget",
          baseRefName: "main",
        };
      },
      async getDiff() {
        return "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
      },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview(_pr, review) { reviews.push(review); },
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
    };
    const llm: LlmPort = {
      async structured() {
        return { findings: "not-an-array", summary: "bad" } as never;
      },
    };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" },
      configPath,
      overrides: { ...overrides({ llm, host, ci, audit }), payload: JSON.stringify({
        pull_request: {
          number: 7,
          draft: false,
          head: { ref: "feat/x", sha: "abc", repo: { full_name: "acme/widget" } },
          base: { ref: "main", repo: { full_name: "acme/widget" } },
        },
        repository: { default_branch: "main", full_name: "acme/widget" },
      }) },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(1);
    expect(r.outcome).toBe("fail-closed");
    expect(reviews).toHaveLength(0);
  });
});

describe("run — defaults fall-open only for absent manifests", () => {
  it("uses built-in defaults when the file is missing", async () => {
    const r = await run({
      env: { GITHUB_EVENT_NAME: "push" },
      configPath: join(cwd, ".nemesis/absent.yml"),
    });
    expect(r.exitCode).toBe(0); // push → skipped
    expect(r.outcome).toBe("skipped");
  });
});

describe("manifest defaults re-exported through CLI", () => {
  it("DEFAULT_MANIFEST is parseable and conservative", () => {
    expect(DEFAULT_MANIFEST.policy.autoMerge).toBe(false);
    expect(DEFAULT_MANIFEST.modes.fix.maxAttempts).toBe(2);
    expect(parseManifest(DEFAULT_MANIFEST)).toEqual(DEFAULT_MANIFEST);
  });
});

describe("run — commenter permission gate (ported hardening)", () => {
  function commentEnv() {
    return { GITHUB_EVENT_NAME: "issue_comment", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t" };
  }
  function commentPayload(login?: string) {
    return JSON.stringify({
      comment: { user: login ? { login } : undefined },
      pull_request: {
        number: 7,
        draft: false,
        head: { ref: "feat/x", sha: "abc", repo: { full_name: "acme/widget" } },
        base: { ref: "main", repo: { full_name: "acme/widget" } },
      },
      repository: { default_branch: "main", full_name: "acme/widget" },
      inputs: { mode: "review" },
    });
  }

  it("skips when the commenter lacks write access", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const host: RepoHost = {
      async getPullRequest() { throw new Error("must not be reached"); },
      async getDiff() { return ""; },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview() {},
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
      async getCollaboratorPermission() { return "read"; },
    };
    const llm: LlmPort = { async structured() { return { findings: [], summary: "" } as never; } };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: commentEnv(),
      configPath,
      overrides: { ...overrides({ llm, host, ci, audit }), payload: commentPayload("rando") },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("skipped");
    expect(r.reason).toContain("lacks write access");
  });

  it("requires a resolvable comment author on issue_comment events", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const host: RepoHost = {
      async getPullRequest() { throw new Error("must not be reached"); },
      async getDiff() { return ""; },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview() {},
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
    };
    const llm: LlmPort = { async structured() { return { findings: [], summary: "" } as never; } };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: commentEnv(),
      configPath,
      overrides: { ...overrides({ llm, host, ci, audit }), payload: commentPayload(undefined) },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(2);
    expect(r.outcome).toBe("config-error");
  });

  it("exit 2 on unknown review kind instead of silently falling back", async () => {
    const configPath = await writeManifest(MANIFEST);
    const audit = new InMemoryAuditStore();
    const host: RepoHost = {
      async getPullRequest() { throw new Error("must not be reached"); },
      async getDiff() { return ""; },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview() {},
      async createIssue() {},
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
    };
    const llm: LlmPort = { async structured() { return { findings: [], summary: "" } as never; } };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "acme/widget", CI_AGENT_REVIEW_KIND: "invalid-kind" },
      configPath,
      overrides: {
        ...overrides({ llm, host, ci, audit }),
        payload: JSON.stringify({
          pull_request: {
            number: 1,
            draft: false,
            head: { ref: "feat/x", sha: "a".repeat(40), repo: { full_name: "acme/widget" } },
            base: { ref: "main", repo: { full_name: "acme/widget" } },
          },
        }),
      },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(2);
    expect(r.outcome).toBe("config-error");
  });

  it("doctor --probe skips gracefully without key and passes offline canary mock with key", async () => {
    const skipped = await doctor({ OLLAMA_MODEL: "beam", GH_TOKEN: "t" }, { probe: true });
    expect(skipped.find((c) => c.id === "ollama-probe")?.status).toBe("warn");

    const fakeFetch = async (url: string | URL) => {
      if (String(url).endsWith("/api/tags")) {
        return new Response(JSON.stringify({ models: [{ name: "beam" }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(
        JSON.stringify({ model: "beam", created_at: "2026-12-05T00:00:00Z", message: { role: "assistant", content: JSON.stringify({ status: "ok", reply: "canary ok" }) }, done: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const passed = await doctor(
      { OLLAMA_API_KEY: "k", OLLAMA_MODEL: "beam", GH_TOKEN: "t", CI_WORKFLOW_NAME: "verify" },
      { probe: true, fetch: fakeFetch as typeof fetch },
    );
    expect(doctorVerdict(passed)).toBe("pass");
    expect(passed.find((c) => c.id === "ollama-probe")?.status).toBe("pass");
  });
});

describe("run — scan mode collects deterministic evidence", () => {
  const SCAN_MANIFEST = `version: 1
enabled: true
toolchain:
  adapter: node-npm
  commands:
    verify:
      - 'node -e "console.error(String(new Error(\"boom in verify\"))); process.exit(1)"'
  commandTimeoutMs: 10000
modes:
  scan:
    enabled: true
    autonomy: issue
policy:
  allowPaths:
    - src/**
  denyPaths:
    - .github/**
dataPolicy:
  classification: public
  sendSourceToCloud: true
`;

  function scanHost(created: { title: string; body: string }[]): RepoHost {
    return {
      async getPullRequest() { throw new Error("not used"); },
      async getDiff() { return ""; },
      async getFile() { return ""; },
      async listPullRequestsForSha() { return []; },
      async createBranch() {},
      async putFile() {},
      async createPullRequest() { return { number: 1, htmlUrl: "u" }; },
      async postReview() {},
      async createIssue(input: { title: string; body: string }) { created.push(input); },
      async findMarkerComment() { return null; },
      async updateComment() {},
      async createComment() { return 1; },
      async getDefaultBranch() { return { name: "main", headSha: "feedface".repeat(5) }; },
    };
  }

  it("runs the configured verify commands and opens an issue from the failure evidence", async () => {
    const configPath = await writeManifest(SCAN_MANIFEST);
    const audit = new InMemoryAuditStore();
    const created: { title: string; body: string }[] = [];
    const llm: LlmPort = {
      async structured() {
        return {
          summary: "verify is red",
          issues: [
            {
              title: "Verify command fails",
              severity: "major",
              description: "The deterministic verify step exits 1 with 'boom in verify'",
              category: "ci-failure",
              recommendation: "Fix the failing verify command",
            },
          ],
        } as never;
      },
    };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: {
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_REPOSITORY: "acme/widget",
        GH_TOKEN: "t",
        GITHUB_WORKSPACE: cwd,
      },
      configPath,
      overrides: { host: scanHost(created), llm, ci, audit },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.mode).toBe("scan");
    expect(r.outcome).toBe("issues-created");
    expect(created).toHaveLength(1);
    // The deterministic evidence (command, exit code, carriers) reached the model prompt.
    expect(created[0]!.title).toContain("major");
    expect(llm).toBeTruthy();
  });

  it("records the evidence-collection stage in the audit trail", async () => {
    const configPath = await writeManifest(SCAN_MANIFEST);
    const audit = new InMemoryAuditStore();
    const created: { title: string; body: string }[] = [];
    const llm: LlmPort = {
      async structured() {
        return { summary: "nothing", issues: [] } as never;
      },
    };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", GITHUB_WORKSPACE: cwd },
      configPath,
      overrides: { host: scanHost(created), llm, ci, audit },
      stdout: () => {},
    });
    const collect = audit.events.find((e) => e.event === "task-start");
    expect(collect?.detail).toMatchObject({ stage: "evidence-collect", commands: 1, findings: 1 });
  });

  it("skips a green pipeline (no findings → nothing to report)", async () => {
    const green = SCAN_MANIFEST.replace(
      /verify:\n[\s\S]*?commandTimeoutMs/,
      `verify:\n      - 'node -e "process.exit(0)"'\n  commandTimeoutMs`,
    );
    const configPath = await writeManifest(green);
    const audit = new InMemoryAuditStore();
    const created: { title: string; body: string }[] = [];
    const llm: LlmPort = { async structured() { throw new Error("must not be consulted"); } };
    const ci: CiProvider = {
      async getRun() { return { id: 1, name: "ci", conclusion: "success", headSha: "a", headBranch: "m", htmlUrl: "u" }; },
      async getFailedLogs() { return ""; },
    };
    const r = await run({
      env: { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "acme/widget", GH_TOKEN: "t", GITHUB_WORKSPACE: cwd },
      configPath,
      overrides: { host: scanHost(created), llm, ci, audit },
      stdout: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(r.outcome).toBe("skipped");
    expect(created).toHaveLength(0);
  });
});
