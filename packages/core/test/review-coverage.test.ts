import { describe, it, expect } from "vitest";
import { runReview, parseLedger } from "../src/review.js";
import { nextCoverage, parseCoverage, planBatch, serializeCoverage } from "../src/review-coverage.js";
import type { LlmPort, PullRequestRef } from "../src/types.js";
import { VERIFICATION_RESULT_SCHEMA } from "../src/review-verify.js";
import { FakeRepoHost, InMemoryAudit, PR, autoConfirmVerification, testManifest } from "./fakes.js";

const fileDiff = (path: string, body: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,1 @@\n+${body}\n`;

const CLEAN = { findings: [], summary: "clean" };
const INVALID = { nonsense: true };

/** Answers per chunk path, so a test can fail one chunk and pass the others. */
class ScriptedLlm implements LlmPort {
  calls: string[] = [];
  constructor(private readonly answer: (path: string, call: number) => unknown) {}
  async structured<T>(input: { schema: object; user: string }): Promise<T> {
    if (input.schema === VERIFICATION_RESULT_SCHEMA) return autoConfirmVerification(input.user) as T;
    const path = /Diff chunk — (\S+)/.exec(input.user)?.[1] ?? "?";
    this.calls.push(path);
    const out = this.answer(path, this.calls.length);
    if (out instanceof Error) throw out;
    return out as T;
  }
}

function setup(diff: string, maxChunks = 6) {
  const host = new FakeRepoHost();
  host.prs.set(PR.number, PR);
  host.diffs.set(PR.number, diff);
  return { host, audit: new InMemoryAudit(), manifest: testManifest({ modes: { review: { maxChunks } } }) };
}

const ledgerOf = (host: FakeRepoHost) => parseLedger(host.markerComments.get(PR.number)?.body ?? "");
const THREE = fileDiff("src/a.ts", "const a = 1;") + fileDiff("src/b.ts", "const b = 2;") + fileDiff("src/c.ts", "const c = 3;");

describe("partial coverage and resume", () => {
  it("marks a budget-limited run PARTIAL and does not record the head", async () => {
    const { host, audit, manifest } = setup(THREE, 2);
    const llm = new ScriptedLlm(() => CLEAN);
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toEqual(["src/a.ts", "src/b.ts"]);
    expect(r.coverage).toMatchObject({ status: "partial", total: 3, covered: 2, reviewedThisRun: 2, pending: ["src/c.ts"] });
    const body = host.markerComments.get(PR.number)!.body;
    expect(body).toContain("Coverage PARTIAL: 2/3 chunk(s) reviewed");
    expect(body).toContain("Not yet reviewed — resumes on the next run (1)");
    expect(body).not.toContain("Coverage COMPLETE");
    expect(ledgerOf(host).reviewedHeads).toEqual([]);
  });

  it("resumes with only the uncovered chunks, then completes and gates the head", async () => {
    const { host, audit, manifest } = setup(THREE, 2);
    const llm = new ScriptedLlm(() => CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    const second = await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(second.coverage).toMatchObject({ status: "complete", covered: 3, reviewedThisRun: 1 });
    expect(ledgerOf(host).reviewedHeads).toEqual([{ kind: "correctness", sha: PR.headSha }]);

    const third = await runReview(PR, { host, llm, audit, manifest });
    expect(third.skipReasons?.map((x) => x.code)).toEqual(["already-reviewed"]);
    expect(llm.calls).toHaveLength(3);
  });

  it("re-reviews only changed chunks after a new push", async () => {
    const { host, audit, manifest } = setup(THREE);
    const llm = new ScriptedLlm(() => CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    const pushed: PullRequestRef = { ...PR, headSha: "fff999eee888" };
    host.prs.set(PR.number, pushed);
    host.diffs.set(PR.number, THREE.replace("const b = 2;", "const b = 22;"));
    const r = await runReview(pushed, { host, llm, audit, manifest });
    expect(llm.calls).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/b.ts"]);
    expect(r.coverage).toMatchObject({ status: "complete", covered: 3, reviewedThisRun: 1 });
    // The superseded chunk id is pruned, so the ledger holds one diff's worth of ids.
    expect(ledgerOf(host).coverage.get("correctness")?.size).toBe(3);
  });

  it("keeps coverage per review kind", async () => {
    const { host, audit, manifest } = setup(THREE);
    const llm = new ScriptedLlm(() => CLEAN);
    await runReview(PR, { host, llm, audit, manifest, reviewRequest: { kind: "correctness" } });
    const sec = await runReview(PR, { host, llm, audit, manifest, reviewRequest: { kind: "security" } });
    expect(llm.calls).toHaveLength(6);
    expect(sec.coverage?.status).toBe("complete");
  });
});

describe("per-chunk failure isolation", () => {
  it("posts findings from good chunks, reports the failed chunk, and retries only it", async () => {
    const { host, audit, manifest } = setup(THREE);
    const finding = { findings: [{ path: "src/a.ts", line: 1, quote: "const a = 1;", severity: "major", message: "a is wrong" }], summary: "x" };
    const llm = new ScriptedLlm((path) => (path === "src/a.ts" ? finding : path === "src/b.ts" ? INVALID : CLEAN));
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(r.posted).toBe(true);
    expect(r.findings).toBe(1);
    expect(r.coverage).toMatchObject({ status: "partial", covered: 2, failed: ["src/b.ts"], pending: [] });
    const review = host.reviews[0]!.review;
    expect(review.body).toContain("Coverage PARTIAL: 2/3");
    expect(review.body).toContain("Failed — model output rejected, retried on the next run (1)");
    expect(audit.eventsOf("llm-reject")).toHaveLength(1);
    expect(ledgerOf(host).reviewedHeads).toEqual([]);

    const retry = await runReview(PR, { host, llm: new ScriptedLlm(() => CLEAN), audit, manifest });
    expect(retry.coverage).toMatchObject({ status: "complete", reviewedThisRun: 1 });
    expect(host.reviews).toHaveLength(1);
  });

  it("stops after consecutive failures and leaves the rest pending", async () => {
    const diff = THREE + fileDiff("src/d.ts", "const d = 4;");
    const { host, audit, manifest } = setup(diff);
    const llm = new ScriptedLlm((_, call) => (call === 1 ? CLEAN : new Error("503 upstream")));
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toHaveLength(3);
    expect(r.coverage).toMatchObject({ status: "partial", covered: 1, failed: ["src/b.ts", "src/c.ts"], pending: ["src/d.ts"] });
  });

  it("does not let repeated schema rejections stop the run", async () => {
    const diff = THREE + fileDiff("src/d.ts", "const d = 4;");
    const { host, audit, manifest } = setup(diff);
    const llm = new ScriptedLlm((path) => (path === "src/a.ts" || path === "src/b.ts" ? INVALID : CLEAN));
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toHaveLength(4);
    expect(r.coverage).toMatchObject({ status: "partial", covered: 2, failed: ["src/a.ts", "src/b.ts"], pending: [] });
  });

  it("fails closed and writes no ledger when every chunk fails", async () => {
    const { host, audit, manifest } = setup(THREE);
    const llm = new ScriptedLlm(() => INVALID);
    await expect(runReview(PR, { host, llm, audit, manifest })).rejects.toThrow(/fail-closed: chunk src\/a\.ts failed schema validation/);
    expect(host.reviews).toHaveLength(0);
    expect(host.markerComments.get(PR.number)).toBeUndefined();
  });
});

describe("coverage ledger encoding", () => {
  it("round-trips and ignores malformed entries", () => {
    const ledger = new Map([["correctness", new Set(["aaaaaaaaaaaa", "bbbbbbbbbbbb"])], ["security", new Set<string>()]]);
    const line = serializeCoverage(ledger);
    expect(line).toBe("correctness=aaaaaaaaaaaa.bbbbbbbbbbbb");
    const parsed = parseCoverage(`x\ncoverage: ${line};BAD KIND=aaaaaaaaaaaa;testing=nothex.cccccccccccc\n`);
    expect([...parsed.get("correctness")!]).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    expect([...parsed.get("testing")!]).toEqual(["cccccccccccc"]);
    expect(parsed.has("BAD KIND")).toBe(false);
  });

  it("parses a legacy ledger with no coverage line as empty", () => {
    expect(parseCoverage("last-run: t\nfingerprints: aaa\nreviewed-heads: correctness@abc1234").size).toBe(0);
  });

  it("plans the batch from uncovered chunks in rank order", () => {
    const chunks = ["a", "b", "c"].map((p, i) => ({ id: `${i}`.repeat(12), path: p, label: p, content: "" }));
    const { batch, pending } = planBatch(chunks, new Set(["000000000000"]), 1);
    expect(batch.map((c) => c.path)).toEqual(["b"]);
    expect(pending.map((c) => c.path)).toEqual(["c"]);
  });

  it("prunes every kind to the current diff's chunk ids", () => {
    const prev = new Map([["security", new Set(["111111111111", "222222222222"])]]);
    const next = nextCoverage(prev, "correctness", ["333333333333", "999999999999"], new Set(["111111111111", "333333333333"]));
    expect([...next.get("security")!]).toEqual(["111111111111"]);
    expect([...next.get("correctness")!]).toEqual(["333333333333"]);
  });
});
