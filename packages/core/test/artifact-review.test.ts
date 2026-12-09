import { describe, expect, it } from "vitest";
import { runArtifactReview, parseReviewUnit } from "../src/artifact-review.js";
import type { ReviewUnit } from "../src/artifact-review-types.js";
import { route } from "../src/router.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, testManifest } from "./fakes.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function sampleUnit(over: Partial<ReviewUnit> = {}): ReviewUnit {
  return {
    id: "rails-active-record",
    kind: "skill-library",
    sourceSha: SHA,
    unitHash: "hash-abc",
    primaryPaths: ["skills/rails-active-record/SKILL.md"],
    contextPaths: ["skills/rails-active-record/references/callbacks.md"],
    reviewProfile: "ruby-rails-skills",
    rubricVersion: "rails-skills-v1",
    ...over,
  };
}

function makeHost(files: Record<string, string>, headSha = SHA) {
  const host = new FakeRepoHost();
  for (const [k, v] of Object.entries(files)) host.files.set(k, v);
  const createdIssues: Array<{ title: string; body: string; labels?: string[] }> = [];
  const openIssues: Array<{ number: number; title: string; body: string; labels: string[]; state: string; isPullRequest: boolean }> = [];
  Object.assign(host, {
    getDefaultBranch: async () => ({ name: "main", headSha }),
    listIssues: async () => openIssues,
    createIssue: async (input: { title: string; body: string; labels?: string[] }) => {
      createdIssues.push(input);
      openIssues.push({
        number: openIssues.length + 1,
        title: input.title,
        body: input.body,
        labels: input.labels ?? [],
        state: "open",
        isPullRequest: false,
      });
    },
  });
  return { host, createdIssues, openIssues };
}

describe("CIA-004..009: generic artifact-review contract and security gates", () => {
  const validFiles = {
    "skills/rails-active-record/SKILL.md": "# Rails Active Record\nAlways preserve relation composability.\nLine 3\n",
    "skills/rails-active-record/references/callbacks.md": "Prefer after_commit for external calls.\n",
  };

  it("refuses out-of-scope traversal paths in ReviewUnit", () => {
    expect(() =>
      parseReviewUnit({ ...sampleUnit(), contextPaths: ["../secret.txt"] }),
    ).toThrow(/unsafe/i);
  });

  it("aborts before calling LLM when dataPolicy denies cloud source sharing", async () => {
    const { host, createdIssues } = makeHost(validFiles);
    const llm = new FakeLlm();
    const audit = new InMemoryAudit();
    const manifest = testManifest({ dataPolicy: { sendSourceToCloud: false } });

    const out = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(llm.calls).toHaveLength(0);
    expect(createdIssues).toHaveLength(0);
    expect(audit.eventsOf("policy-reject")).toHaveLength(1);
  });

  it("aborts before calling LLM when sourceSha does not match repository default branch HEAD", async () => {
    const { host } = makeHost(validFiles, "ffffffffffffffffffffffffffffffffffffffff");
    const llm = new FakeLlm();
    const audit = new InMemoryAudit();
    const manifest = testManifest({ modes: { scan: { autonomy: "issue" } } });

    const out = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(out.reason).toContain("revision");
    expect(llm.calls).toHaveLength(0);
  });

  it("fails closed when model cites an out-of-unit path or fabricated evidence", async () => {
    const { host, createdIssues } = makeHost(validFiles);
    const llm = new FakeLlm();
    llm.queue.push({
      unitId: "rails-active-record",
      sourceSha: SHA,
      unitHash: "hash-abc",
      rubricVersion: "rails-skills-v1",
      summary: "Found issue",
      findings: [
        {
          category: "technical-accuracy",
          severity: "major",
          path: "README.md",
          startLine: 1,
          endLine: 1,
          evidence: "Nonexistent outside file",
          problem: "Out of unit path",
          recommendation: "Should be rejected",
          confidence: "high",
          fixClass: "requires-human",
        },
      ],
    });
    const audit = new InMemoryAudit();
    const manifest = testManifest({ modes: { scan: { autonomy: "issue" } } });

    const out = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(createdIssues).toHaveLength(0);
  });

  it("creates deduplicated advisory issues with evidence and does not repeat on rerun", async () => {
    const { host, createdIssues } = makeHost(validFiles);
    const llm = new FakeLlm();
    const finding = {
      category: "verification",
      severity: "minor",
      path: "skills/rails-active-record/SKILL.md",
      startLine: 2,
      endLine: 2,
      evidence: "Always preserve relation composability.",
      problem: "Missing concrete Minitest/RSpec verification step.",
      recommendation: "Add an Active Record relation test assertion example.",
      confidence: "high",
      fixClass: "human-approved",
    };
    llm.queue.push({
      unitId: "rails-active-record",
      sourceSha: SHA,
      unitHash: "hash-abc",
      rubricVersion: "rails-skills-v1",
      summary: "One minor verification gap",
      findings: [finding],
    });
    const audit = new InMemoryAudit();
    const manifest = testManifest({ modes: { scan: { autonomy: "issue" } } });

    const first = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(first.outcome).toBe("issues-created");
    expect(first.issues).toBe(1);
    expect(createdIssues).toHaveLength(1);
    expect(createdIssues[0]!.body).toContain("rails-active-record");
    expect(createdIssues[0]!.body).toContain("nemesis-ci-agent:artifact-review:");

    llm.queue.push({
      unitId: "rails-active-record",
      sourceSha: SHA,
      unitHash: "hash-abc",
      rubricVersion: "rails-skills-v1",
      summary: "Same gap",
      findings: [finding],
    });
    const second = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(second.issues).toBe(0);
    expect(createdIssues).toHaveLength(1);
  });

  it("aborts if default branch HEAD advances mid-review before issue creation", async () => {
    const { host, createdIssues } = makeHost(validFiles, SHA);
    let calls = 0;
    Object.assign(host, {
      getDefaultBranch: async () => {
        calls += 1;
        return { name: "main", headSha: calls === 1 ? SHA : "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
      },
    });
    const llm = new FakeLlm();
    llm.queue.push({
      unitId: "rails-active-record",
      sourceSha: SHA,
      unitHash: "hash-abc",
      rubricVersion: "rails-skills-v1",
      summary: "Gap",
      findings: [
        {
          category: "verification",
          severity: "minor",
          path: "skills/rails-active-record/SKILL.md",
          startLine: 2,
          endLine: 2,
          evidence: "Always preserve relation composability.",
          problem: "Missing test check.",
          recommendation: "Add test.",
          confidence: "high",
          fixClass: "requires-human",
        },
      ],
    });
    const audit = new InMemoryAudit();
    const manifest = testManifest({ modes: { scan: { autonomy: "issue" } } });

    const out = await runArtifactReview({ repo: "acme/skills", unit: sampleUnit() }, { host, llm, audit, manifest });
    expect(out.outcome).toBe("aborted");
    expect(out.reason).toContain("stale");
    expect(createdIssues).toHaveLength(0);
  });

  it("routes workflow_dispatch with artifact-review selectedMode", () => {
    const d = route({ eventName: "workflow_dispatch", selectedMode: "artifact-review", repo: "acme/skills", defaultBranch: "main" });
    expect(d).toEqual({
      task: { mode: "artifact-review", repo: "acme/skills", sha: "main", isFork: false },
      via: "workflow_dispatch → artifact-review",
    });
  });
});
