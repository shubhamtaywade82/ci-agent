import { describe, expect, it } from "vitest";
import { DEFAULT_MANIFEST, runIssueFix } from "../src/index.js";
import type { IssueSummaryRef } from "../src/issue-fix.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, testManifest } from "./fakes.js";

function makeHost(issues: IssueSummaryRef[], files: Record<string, string>) {
  const host = new FakeRepoHost();
  for (const [k, v] of Object.entries(files)) host.files.set(k, v);
  Object.assign(host, {
    getDefaultBranch: async () => ({ name: "main", headSha: "deadbeef1234567890" }),
    listIssues: async () => issues,
    listIssueComments: async () => [],
    listSnapshotPaths: async () => Object.keys(files),
  });
  return host;
}

describe("CIA-001..003: issue-fix preflight, patch boundaries, and priority", () => {
  const optIn = DEFAULT_MANIFEST.modes.fix.optInLabel;

  it("CIA-001: aborts before calling LLM when dataPolicy denies cloud source sharing", async () => {
    const issue: IssueSummaryRef = {
      number: 11,
      title: "Fix src/app.ts",
      body: "Please update src/app.ts",
      labels: [optIn],
      state: "open",
      isPullRequest: false,
    };
    const host = makeHost([issue], { "src/app.ts": "export const x = 1;\n" });
    const llm = new FakeLlm();
    const audit = new InMemoryAudit();
    const manifest = testManifest({
      dataPolicy: { sendSourceToCloud: false },
      policy: { allowPaths: ["src/**"] },
    });

    const out = await runIssueFix({ repo: "acme/widget", issueNumber: 11 }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(llm.calls).toHaveLength(0);
    expect(audit.eventsOf("policy-reject")).toHaveLength(1);
    expect(host.markerComments.size).toBe(0);
  });

  it("CIA-001: aborts before calling LLM when candidate path matches redactPaths", async () => {
    const issue: IssueSummaryRef = {
      number: 12,
      title: "Fix src/secrets-config.ts",
      body: "Check src/secrets-config.ts",
      labels: [optIn],
      state: "open",
      isPullRequest: false,
    };
    const host = makeHost([issue], { "src/secrets-config.ts": "export const k = 1;\n" });
    const llm = new FakeLlm();
    const audit = new InMemoryAudit();
    const manifest = testManifest({
      dataPolicy: { sendSourceToCloud: true, redactPaths: ["**/*secrets*"] },
      policy: { allowPaths: ["src/**"] },
    });

    const out = await runIssueFix({ repo: "acme/widget", issueNumber: 12 }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(llm.calls).toHaveLength(0);
    expect(audit.eventsOf("policy-reject")).toHaveLength(1);
  });

  it("CIA-002: rejects proposals touching files never shown to the model", async () => {
    const issue: IssueSummaryRef = {
      number: 15,
      title: "Fix src/app.ts",
      body: "Bug in src/app.ts",
      labels: [optIn],
      state: "open",
      isPullRequest: false,
    };
    const host = makeHost([issue], {
      "src/app.ts": "export const ok = 1;\n",
      "src/other.ts": "export const untouchable = true;\n",
    });
    const llm = new FakeLlm();
    llm.queue.push({
      diagnosis: "Touch another file",
      confidence: "high",
      risk: "low",
      files: [{ path: "src/other.ts", content: "export const untouchable = false;\n" }],
      expectedValidation: ["npm test"],
      rationale: "unseen patch",
    });
    const audit = new InMemoryAudit();
    const manifest = testManifest({
      dataPolicy: { sendSourceToCloud: true },
      policy: { allowPaths: ["src/**"] },
    });

    const out = await runIssueFix({ repo: "acme/widget", issueNumber: 15 }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(out.reason).toContain("not shown to the model");
    expect(host.branches).toHaveLength(0);
    expect(host.commits).toHaveLength(0);
  });

  it("CIA-003: prioritizes highest priority/severity label then oldest age before issue number", async () => {
    const issues: IssueSummaryRef[] = [
      {
        number: 2,
        title: "Low cleanup in src/low.ts",
        body: "See src/low.ts",
        labels: [optIn, "priority:low"],
        state: "open",
        isPullRequest: false,
        createdAt: "2026-12-01T00:00:00Z",
      },
      {
        number: 9,
        title: "Major bug in src/newer-high.ts",
        body: "See src/newer-high.ts",
        labels: [optIn, "priority:high"],
        state: "open",
        isPullRequest: false,
        createdAt: "2026-12-05T00:00:00Z",
      },
      {
        number: 14,
        title: "Older high bug in src/older-high.ts",
        body: "See src/older-high.ts",
        labels: [optIn, "priority:high"],
        state: "open",
        isPullRequest: false,
        createdAt: "2026-12-02T00:00:00Z",
      },
    ];
    const host = makeHost(issues, {});
    const llm = new FakeLlm();
    const audit = new InMemoryAudit();

    const out = await runIssueFix({ repo: "acme/widget" }, { host, llm, audit, manifest: testManifest() });
    expect(out.outcome).toBe("skipped");
    expect(out.issueNumber).toBe(14);
  });
});
