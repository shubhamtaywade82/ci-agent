import { describe, it, expect } from "vitest";
import { runReview } from "../src/review.js";
import { resolveEndLine, MAX_RANGE_LINES } from "../src/diff.js";
import type { PullRequestReviewInput } from "../src/types.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, PR, SAMPLE_DIFF, testManifest } from "./fakes.js";

/**
 * Anchors are the added lines of the new file (hunkRightLines records only "+" lines).
 * In SAMPLE_DIFF, src/math.ts has added lines 2, 4 and 5. Line 3 is an unchanged line, so
 * a range that spans it is not fully anchored and must fall back to its first line.
 */

function setup(host: FakeRepoHost = new FakeRepoHost()) {
  const audit = new InMemoryAudit();
  const llm = new FakeLlm();
  host.diffs.set(PR.number, SAMPLE_DIFF);
  host.prs.set(PR.number, PR);
  return { host, audit, llm };
}

/** A host that rejects any review with inline comments, as GitHub does with a 422. */
class InlineRejectingHost extends FakeRepoHost {
  attempts = 0;
  constructor(private readonly alsoRejectBodyOnly: boolean) {
    super();
  }
  override async postReview(pr: number, review: PullRequestReviewInput): Promise<void> {
    this.attempts += 1;
    if (review.comments.length > 0) {
      throw new Error("GitHub API error 422 on /pulls/7/reviews: line must be part of the diff");
    }
    if (this.alsoRejectBodyOnly) {
      throw new Error("GitHub API error 500 on /pulls/7/reviews");
    }
    return super.postReview(pr, review);
  }
}

describe("multi-line findings", () => {
  it("posts a multi-line comment when every line in the range is an added line", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push({
      findings: [
        { path: "src/math.ts", line: 4, endLine: 5, severity: "major", kind: "advice", message: "range over the added block" },
      ],
      summary: "one range",
    });
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });

    const review = host.reviews[0]!.review;
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0]).toMatchObject({ path: "src/math.ts", line: 4, endLine: 5, side: "RIGHT" });
    expect(review.body).toContain("src/math.ts:4-5");
    // The review is pinned to the head the diff was built from.
    expect(review.headSha).toBe(PR.headSha);
  });

  it("falls back to the first line when the range spans an unchanged line", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push({
      findings: [{ path: "src/math.ts", line: 2, endLine: 5, severity: "major", kind: "advice", message: "range spans line 3" }],
      summary: "range over context",
    });
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });

    const comment = host.reviews[0]!.review.comments[0]!;
    expect(comment.line).toBe(2);
    expect(comment).not.toHaveProperty("endLine");
  });

  it("drops the range and keeps the first line when part of the range leaves the diff", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push({
      findings: [{ path: "src/math.ts", line: 2, endLine: 9, severity: "major", kind: "advice", message: "range leaves the diff" }],
      summary: "bad range",
    });
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });

    const comment = host.reviews[0]!.review.comments[0]!;
    expect(comment.line).toBe(2);
    expect(comment).not.toHaveProperty("endLine");
  });
});

describe("resolveEndLine", () => {
  const anchors = new Set([1, 2, 3, 4, 5]);

  it("returns the end line only for a fully anchored range that is after the start", () => {
    expect(resolveEndLine(anchors, 2, 5)).toBe(5);
    expect(resolveEndLine(anchors, 2, undefined)).toBeUndefined();
    expect(resolveEndLine(anchors, 3, 2)).toBeUndefined();
    expect(resolveEndLine(anchors, 3, 3)).toBeUndefined();
  });

  it("rejects a range with a gap of lines that are not anchored", () => {
    expect(resolveEndLine(new Set([2, 4]), 2, 4)).toBeUndefined();
  });

  it("caps the range length at MAX_RANGE_LINES inclusive lines", () => {
    const wide = new Set(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(resolveEndLine(wide, 1, MAX_RANGE_LINES)).toBe(MAX_RANGE_LINES);
    expect(resolveEndLine(wide, 1, MAX_RANGE_LINES + 1)).toBeUndefined();
  });
});

describe("body-only fallback", () => {
  it("re-posts the findings as a body-only review when the host rejects inline comments", async () => {
    const host = new InlineRejectingHost(false);
    const { audit, llm } = setup(host);
    llm.queue.push({
      findings: [{ path: "src/math.ts", line: 2, severity: "major", kind: "advice", message: "return value changed silently" }],
      summary: "one finding",
    });
    llm.queue.push({ findings: [], summary: "clean" });

    const result = await runReview(PR, { host, llm, audit, manifest: testManifest() });

    expect(result.posted).toBe(true);
    expect(host.attempts).toBe(2);
    expect(host.reviews).toHaveLength(1);
    const review = host.reviews[0]!.review;
    expect(review.comments).toEqual([]);
    expect(review.body).toContain("Inline comments could not be placed on the diff");
    expect(review.body).toContain("src/math.ts:2");
    expect(review.body).toContain("return value changed silently");

    const applied = audit.eventsOf("action-applied")[0]!;
    expect(applied.outcome).toBe("success");
    expect(applied.detail).toMatchObject({ inline: false, findings: 1 });
    expect(String(applied.detail?.reason)).toContain("422");
  });

  it("fails closed when the body-only retry also fails", async () => {
    const host = new InlineRejectingHost(true);
    const { audit, llm } = setup(host);
    llm.queue.push({
      findings: [{ path: "src/math.ts", line: 2, severity: "major", kind: "advice", message: "return value changed silently" }],
      summary: "one finding",
    });
    llm.queue.push({ findings: [], summary: "clean" });

    await expect(runReview(PR, { host, llm, audit, manifest: testManifest() })).rejects.toThrow("500");
    expect(host.reviews).toHaveLength(0);
  });

  it("does not retry when there were no inline comments to drop", async () => {
    const host = new InlineRejectingHost(true);
    const { audit, llm } = setup(host);
    llm.queue.push({ findings: [], summary: "clean" });
    llm.queue.push({ findings: [], summary: "clean" });

    // No findings means no review is posted, so the host is never asked. The fallback
    // path must not run without a rejected inline review.
    const result = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(result.posted).toBe(false);
    expect(host.attempts).toBe(0);
  });
});
