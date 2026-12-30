import { describe, it, expect } from "vitest";
import { renderInlineComment, renderReviewBody } from "../src/review-body.js";
import { runReview, MARKER, parseLedger, partitionDiff, buildAnchors, filterReviewableFiles } from "../src/review.js";
import type { CoverageReport } from "../src/review-coverage.js";
import { buildAnchorLines } from "../src/diff.js";
import { LlmUnavailableError } from "../src/llm-errors.js";
import { VERIFICATION_RESULT_SCHEMA } from "../src/review-verify.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, PR, SAMPLE_DIFF, testManifest } from "./fakes.js";

function setup() {
  const host = new FakeRepoHost();
  const audit = new InMemoryAudit();
  const llm = new FakeLlm();
  host.diffs.set(PR.number, SAMPLE_DIFF);
  host.prs.set(PR.number, PR);
  return { host, audit, llm };
}

const GOOD = {
  findings: [
    { path: "src/math.ts", line: 2, quote: "return a + b", severity: "major", message: "return value changed silently" },
  ],
  summary: "one finding",
};

const ANCHOR_DIFF = [
  "diff --git a/src/anchor.ts b/src/anchor.ts",
  "--- a/src/anchor.ts",
  "+++ b/src/anchor.ts",
  "@@ -1,2 +1,4 @@",
  " context",
  "+added one",
  "+added two",
  " context2",
].join("\n");

describe("runReview", () => {
  it("posts one COMMENT review with in-diff inline comments", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    llm.queue.push({ findings: [], summary: "clean" }); // README.md chunk
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(true);
    expect(r.findings).toBe(1);
    expect(host.reviews).toHaveLength(1);
    const review = host.reviews[0]!.review;
    expect(review.event).toBe("COMMENT");
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0]!.path).toBe("src/math.ts");
    expect(review.comments[0]!.line).toBe(2);
    expect(review.comments[0]!.side).toBe("RIGHT");
  });

  it("drops findings anchored outside the diff's right side", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push({
      findings: [
        { path: "src/math.ts", line: 2, severity: "minor", message: "in diff" },
        { path: "src/math.ts", line: 99, severity: "major", message: "out of diff" },
        { path: "other/file.ts", line: 1, severity: "info", message: "wrong file" },
      ],
      summary: "mixed",
    });
    llm.queue.push({ findings: [], summary: "clean" }); // README.md chunk
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.findings).toBe(1);
    expect(host.reviews[0]!.review.comments).toHaveLength(1);
    expect(host.reviews[0]!.review.comments[0]!.line).toBe(2);
  });

  it("relocates a finding to the added line that uniquely matches its quote", async () => {
    const { host, audit, llm } = setup();
    host.diffs.set(PR.number, ANCHOR_DIFF);
    llm.queue.push({
      findings: [
        { path: "src/anchor.ts", line: 2, quote: "added   two", severity: "major", message: "quote identifies the next line" },
      ],
      summary: "one relocated finding",
    });
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.findings).toBe(1);
    const review = host.reviews[0]!.review;
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0]).toMatchObject({ path: "src/anchor.ts", line: 3, side: "RIGHT" });
    expect(review.body).toContain("src/anchor.ts:3");
  });

  it("drops a finding whose quote matches no added line", async () => {
    const { host, audit, llm } = setup();
    host.diffs.set(PR.number, ANCHOR_DIFF);
    llm.queue.push({
      findings: [
        { path: "src/anchor.ts", line: 2, quote: "not-in-this-diff", severity: "major", message: "hallucinated quote" },
      ],
      summary: "one dropped finding",
    });
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(false);
    expect(r.findings).toBe(0);
    expect(host.reviews).toHaveLength(0);
  });

  it("drops a finding when its quote matches more than one added line", async () => {
    const { host, audit, llm } = setup();
    host.diffs.set(PR.number, [
      "diff --git a/src/anchor.ts b/src/anchor.ts",
      "--- a/src/anchor.ts",
      "+++ b/src/anchor.ts",
      "@@ -1,1 +1,4 @@",
      " context",
      "+duplicate",
      "+duplicate",
      "+unique",
    ].join("\n"));
    llm.queue.push({
      findings: [
        { path: "src/anchor.ts", line: 4, quote: "duplicate", severity: "major", message: "ambiguous quote" },
      ],
      summary: "one dropped finding",
    });
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.findings).toBe(0);
    expect(host.reviews).toHaveLength(0);
  });

  it("fails closed when the LLM payload violates the schema", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push({ nonsense: true });
    await expect(runReview(PR, { host, llm, audit, manifest: testManifest() })).rejects.toThrow(
      /fail-closed: chunk .* failed schema validation: \S/,
    );
    expect(host.reviews).toHaveLength(0); // nothing posted
    expect(audit.eventsOf("llm-reject").length).toBeGreaterThanOrEqual(1);
  });

  it("accepts a valid payload whose usage is non-enumerable metadata, not a payload key", async () => {
    const { host, audit, llm } = setup();
    const payload = Object.defineProperty({ findings: [], summary: "clean" }, "__usage", {
      value: { model: "gpt-oss:120b" },
      enumerable: false,
    });
    llm.queue.push(payload);
    await expect(runReview(PR, { host, llm, audit, manifest: testManifest() })).resolves.toMatchObject({ findings: 0 });
  });

  it("fails closed when the LLM port throws", async () => {
    const { host, audit, llm } = setup();
    llm.error = new Error("boom");
    await expect(runReview(PR, { host, llm, audit, manifest: testManifest() })).rejects.toThrow(/fail-closed/);
    expect(audit.eventsOf("llm-reject").length).toBeGreaterThanOrEqual(1);
  });

  it("skips benignly when the provider reports an auth or billing rejection", async () => {
    const { host, audit, llm } = setup();
    llm.error = new LlmUnavailableError("your subscription payment is past due", { kind: "billing", status: 402 });
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(false);
    expect(r.findings).toBe(0);
    expect(r.skipReasons?.map((x) => x.code)).toEqual(["llm-unavailable"]);
    expect(r.skipReasons?.[0]?.detail).toContain("subscription payment is past due");
    expect(host.reviews).toHaveLength(0);
    expect(host.markerComments.get(PR.number)).toBeUndefined();
    expect(audit.eventsOf("task-skip").some((e) => e.outcome === "skipped")).toBe(true);
    expect(audit.eventsOf("llm-reject").some((e) => e.outcome === "skipped")).toBe(true);
  });

  it("classifies a provider status error thrown by a port without the typed wrapper", async () => {
    const { host, audit, llm } = setup();
    llm.error = Object.assign(new Error("unauthorized"), { status: 401 });
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(false);
    expect(r.skipReasons?.map((x) => x.code)).toEqual(["llm-unavailable"]);
    expect(host.reviews).toHaveLength(0);
  });

  it("skips benignly when the verifier call hits a provider availability rejection", async () => {
    const { host, audit, llm } = setup();
    const original = llm.structured.bind(llm);
    llm.structured = async (input) => {
      if (input.schema === VERIFICATION_RESULT_SCHEMA) {
        throw Object.assign(new Error("your subscription payment is past due"), { status: 402 });
      }
      return original(input);
    };
    llm.queue.push(GOOD);
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(false);
    expect(r.skipReasons?.map((x) => x.code)).toEqual(["llm-unavailable"]);
    expect(host.reviews).toHaveLength(0);
    expect(host.markerComments.get(PR.number)).toBeUndefined();
  });

  it("skips cleanly when there are no reviewable chunks", async () => {
    const { host, audit, llm } = setup();
    host.diffs.set(PR.number, "");
    const r = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r.posted).toBe(false);
    expect(llm.calls).toHaveLength(0); // no consultation at all
  });

  it("writes the marker ledger comment with fingerprints", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    const marker = host.markerComments.get(PR.number);
    expect(marker).toBeDefined();
    expect(marker!.body).toContain(MARKER);
    const ledger = parseLedger(marker!.body);
    expect(ledger.fingerprints.size).toBe(1);
  });

  it("keeps the ledger machine-readable while hiding it and minimizing the marker comment", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    const marker = host.markerComments.get(PR.number)!;
    const commentStart = marker.body.indexOf("<!--");
    const commentEnd = marker.body.indexOf("-->");
    expect(commentStart).toBeGreaterThanOrEqual(0);
    expect(commentEnd).toBeGreaterThan(commentStart);
    const visible = marker.body.slice(0, commentStart) + marker.body.slice(commentEnd + "-->".length);
    expect(visible).not.toContain("last-run:");
    expect(visible).not.toContain("fingerprints:");
    expect(visible).not.toContain("reviewed-heads:");
    const ledger = parseLedger(marker.body);
    expect(ledger.fingerprints.size).toBe(1);
    expect(ledger.reviewedHeads).toEqual([{ kind: "correctness", sha: PR.headSha }]);
    expect(host.minimizedComments).toContain(marker.id);
  });

  it("dedupes findings already recorded in the ledger", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    llm.queue.push(GOOD); // same finding again on re-run
    llm.queue.push({ findings: [], summary: "clean" });
    const r2 = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(r2.findings).toBe(0);
    expect(host.reviews).toHaveLength(1); // second run posts nothing
  });

  it("never approves or requests changes", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(host.reviews.every((r) => r.review.event === "COMMENT")).toBe(true);
  });

  it("marks the untrusted-data rule in the system prompt", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(llm.calls[0]!.system).toContain("UNTRUSTED DATA");
  });

  it("tells the model to report only defects the diff introduces or worsens", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(llm.calls[0]!.system).toContain("introduces or worsens");
  });

  it("tells the model to use absolute new-file line numbers", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(llm.calls[0]!.system).toContain("absolute new-file line number");
    expect(llm.calls[0]!.user).toContain("absolute new-file line number");
  });

  it("requires a quote from the cited added line", async () => {
    const { host, audit, llm } = setup();
    llm.queue.push(GOOD);
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(llm.calls[0]!.system).toContain("`quote`");
    expect(llm.calls[0]!.system).toContain("at least 8 characters");
    expect(llm.calls[0]!.user).toContain("Include `quote`");
    expect(llm.calls[0]!.user).toContain("quote, severity");
  });
});

const FULL: CoverageReport = { status: "complete", total: 4, covered: 4, reviewedThisRun: 4, pending: [], failed: [], excluded: [] };

describe("renderReviewBody", () => {
  const finding = {
    path: "src/math.ts",
    line: 2,
    severity: "major" as const,
    message: "return value changed silently",
  };

  it("states the finding count once and lists the finding", () => {
    const body = renderReviewBody([finding], FULL, { inline: true });
    expect(body.match(/1 finding\(s\)/g)).toHaveLength(1);
    expect(body).toContain("src/math.ts:2");
    expect(body).toContain("return value changed silently");
    expect(body).toContain("Coverage COMPLETE: 4/4 chunk(s) reviewed");
  });

  it("explains the body-only fallback when inline comments cannot be placed", () => {
    const body = renderReviewBody([finding], FULL, { inline: false });
    expect(body.match(/1 finding\(s\)/g)).toHaveLength(1);
    expect(body).toContain("could not be placed");
    expect(body).toContain("return value changed silently");
  });
});

describe("partitionDiff", () => {
  it("chunks each reviewable file, excluding non-reviewable paths", () => {
    const { chunks, excluded } = partitionDiff(SAMPLE_DIFF);
    expect(chunks.map((c) => c.path)).toEqual(["src/math.ts", "README.md"]);
    expect(excluded).toHaveLength(0);
  });

  it("reports lockfiles as intentionally excluded, with a reason", () => {
    const diff = SAMPLE_DIFF.replaceAll("src/math.ts", "package-lock.json");
    const { chunks, excluded } = partitionDiff(diff);
    expect(chunks.map((c) => c.path)).toEqual(["README.md"]);
    expect(excluded).toEqual(["package-lock.json (excluded by path rule)"]);
  });

  it("gives every chunk a stable 12-hex content id", () => {
    const a = partitionDiff(SAMPLE_DIFF).chunks;
    const b = partitionDiff(SAMPLE_DIFF).chunks;
    expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
    for (const c of a) expect(c.id).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(a.map((c) => c.id)).size).toBe(a.length);
  });

  it("numbers every diff line with its absolute new-file line", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -10,2 +10,3 @@",
      " context",
      "+added",
      " context2",
      "@@ -100,2 +101,3 @@",
      " context3",
      "+added2",
      " context4",
    ].join("\n");
    const { chunks } = partitionDiff(diff);
    expect(chunks).toHaveLength(1);
    const content = chunks[0]!.content;
    expect(content).toContain("@@ -10,2 +10,3 @@");
    expect(content).toMatch(/^\s+10 \| context$/m);
    expect(content).toMatch(/^\+ +11 \| added$/m);
    expect(content).toMatch(/^\s+12 \| context2$/m);
    expect(content).toContain("@@ -100,2 +101,3 @@");
    expect(content).toMatch(/^\s+101 \| context3$/m);
    expect(content).toMatch(/^\+ +102 \| added2$/m);
    expect(content).toMatch(/^\s+103 \| context4$/m);
  });

  it("leaves removed lines without a new-file line number", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -20,2 +20,1 @@",
      "-removed",
      " context",
    ].join("\n");
    const { chunks } = partitionDiff(diff);
    expect(chunks[0]!.content).toContain("- ---- | removed");
    expect(chunks[0]!.content).toMatch(/^\s+20 \| context$/m);
  });
});

describe("buildAnchors", () => {
  it("anchors added lines per file", () => {
    const anchors = buildAnchors(SAMPLE_DIFF);
    const math = anchors.get("src/math.ts")!;
    expect(math.has(2)).toBe(true); // +return a + b;
    expect(math.has(4)).toBe(true); // +blank
    expect(math.has(5)).toBe(true); // +ANSWER
    expect(math.has(1)).toBe(false); // context-only
    expect(anchors.get("README.md")!.has(1)).toBe(true);
  });

  it("keeps the added-line content used by quote checks", () => {
    expect(buildAnchorLines(SAMPLE_DIFF).get("src/math.ts")!.get(2)).toBe("  return a + b;");
  });
});

describe("filterReviewableFiles", () => {
  it("filters lockfiles, dist, node_modules, vendored, binaries", () => {
    const paths = [
      "src/a.ts",
      "package-lock.json",
      "packages/cli/pnpm-lock.yaml",
      "dist/index.js",
      "node_modules/x/index.js",
      "vendor/lib/a.js",
      "logo.png",
      "font.woff2",
      "src/a.js.map",
    ];
    const kept = filterReviewableFiles(paths);
    expect(kept).toEqual(["src/a.ts"]);
  });
});

describe("parseLedger", () => {
  it("parses fingerprints and last-run from a marker body", () => {
    const body = [
      "summary line",
      "",
      "last-run: 2026-11-24T01:00:00Z",
      "fingerprints: aaa,bbb",
      MARKER,
    ].join("\n");
    const ledger = parseLedger(body);
    expect(ledger.fingerprints.has("aaa")).toBe(true);
    expect(ledger.fingerprints.has("bbb")).toBe(true);
    expect(ledger.lastRunAt).toBe("2026-11-24T01:00:00Z");
  });
});

describe("sanitization of posted review bodies (ported hardening)", () => {
  it("neutralizes mentions and raw HTML in model findings", async () => {
    const host = new FakeRepoHost();
    host.diffs.set(PR.number, "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n context\n-old\n+new\n context\n");
    const audit = new InMemoryAudit();
    const llm = new FakeLlm();
    llm.queue.push({
      findings: [
        { path: "src/a.ts", line: 2, severity: "major", message: "pings @owner and <script>alert(1)</script>" },
      ],
      summary: "injected <b>markup</b> @someone",
    });
    const out = await runReview(PR, { host, llm, audit, manifest: testManifest() });
    expect(out.posted).toBe(true);
    const review = host.reviews[0]!.review;
    // `<` is escaped so nothing renders as raw HTML; the closing bracket is inert.
    expect(review.body).toContain("&lt;script>");
    expect(review.body).not.toContain("<script>");
    // Mention is broken up by a zero-width space after @.
    expect(review.body).not.toContain("@owner");
    for (const c of review.comments) {
      expect(c.body).not.toContain("<script>");
    }
  });
});

describe("coverage reporting on quiet reviews", () => {
  const MIXED_DIFF =
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n context\n-old\n+new\n context\n" +
    "diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,1 +1,1 @@\n-x\n+y\n";

  it("lists skipped files even when the review finds nothing", async () => {
    const host = new FakeRepoHost();
    host.diffs.set(PR.number, MIXED_DIFF);
    const llm = new FakeLlm();
    llm.queue.push({ findings: [], summary: "clean" });
    await runReview(PR, { host, llm, audit: new InMemoryAudit(), manifest: testManifest() });
    const body = host.markerComments.get(PR.number)!.body;
    expect(body).toContain("0 actionable findings");
    expect(body).toContain("Coverage COMPLETE: 1/1");
    expect(body).toContain("Intentionally excluded (1)");
    expect(body).toContain("package-lock.json (excluded by path rule)");
  });

  it("tells the PR nothing was reviewable instead of staying silent, and keeps the ledger", async () => {
    const host = new FakeRepoHost();
    host.diffs.set(PR.number, MIXED_DIFF.replaceAll("src/a.ts", "package-lock.json"));
    host.markerComments.set(PR.number, { id: 5, body: `old\nlast-run: t\nfingerprints: aaa,bbb\n${MARKER}` });
    const llm = new FakeLlm();
    const out = await runReview(PR, { host, llm, audit: new InMemoryAudit(), manifest: testManifest() });
    expect(out.posted).toBe(false);
    const body = host.markerComments.get(PR.number)!.body;
    expect(body).toContain("no reviewable files");
    expect(body).toContain("Intentionally excluded");
    expect(body).toContain("fingerprints: aaa,bbb");
  });
});

describe("partitionDiff ranking and splitting", () => {
  const fileDiff = (path: string, lines: number) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n` +
    Array.from({ length: lines }, (_, i) => `+line ${i}`).join("\n") +
    "\n";

  it("orders source files ahead of docs", () => {
    const { chunks } = partitionDiff(fileDiff("docs/a.md", 3) + fileDiff("src/z.ts", 3));
    expect(chunks.map((c) => c.path)).toEqual(["src/z.ts", "docs/a.md"]);
  });

  it("puts docs first for a documentation review", () => {
    const { chunks } = partitionDiff(fileDiff("docs/a.md", 3) + fileDiff("src/z.ts", 3), 5_000, "documentation");
    expect(chunks.map((c) => c.path)).toEqual(["docs/a.md", "src/z.ts"]);
  });

  it("splits an oversized hunk by line range instead of truncating it", () => {
    const { chunks, excluded } = partitionDiff(fileDiff("src/big.ts", 5_000), 500);
    expect(excluded).toEqual([]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.content.length).toBeLessThanOrEqual(2_000);
      expect(c.content).not.toContain("[diff truncated");
      expect(c.content.startsWith("diff of src/big.ts\n")).toBe(true);
    }
    // Every added line appears exactly once, with its absolute new-file number.
    const numbered = chunks.flatMap((c) => [...c.content.matchAll(/^\+ +(\d+) \| line /gm)].map((m) => Number(m[1])));
    expect(numbered).toEqual(Array.from({ length: 5_000 }, (_, i) => i + 1));
    expect(chunks[0]!.label).toMatch(/^src\/big\.ts \(part 1\/\d+, new lines 1-\d+\)$/);
    expect(chunks[1]!.content).toContain("(hunk part 2/");
  });

  it("clips only a single line longer than the whole budget", () => {
    const diff = "diff --git a/src/m.js b/src/m.js\n--- a/src/m.js\n+++ b/src/m.js\n@@ -0,0 +1,2 @@\n+" + "x".repeat(10_000) + "\n+tail\n";
    const { chunks } = partitionDiff(diff, 500);
    const all = chunks.map((c) => c.content).join("\n");
    expect(all).toContain("[line truncated");
    expect(all).toMatch(/^\+ +2 \| tail$/m);
  });

  it("reports binary and rename-only files as excluded", () => {
    const diff = [
      "diff --git a/img.bin b/img.bin",
      "Binary files a/img.bin and b/img.bin differ",
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 100%",
      "rename from src/old.ts",
      "rename to src/new.ts",
    ].join("\n");
    const { chunks, excluded } = partitionDiff(diff);
    expect(chunks).toEqual([]);
    expect(excluded).toContain("src/new.ts (no textual changes)");
    expect(excluded.some((e) => e.endsWith("(binary)"))).toBe(true);
  });
});

describe("renderInlineComment", () => {
  it("renders severity, title, message and suggestion", () => {
    const body = renderInlineComment({ path: "a.ts", line: 1, severity: "major", title: "Unguarded spread", message: "limitations may be undefined", suggestion: "default to []" });
    expect(body).toBe("**major** · Unguarded spread\n\nlimitations may be undefined\n\n_Suggestion:_ default to []");
  });

  it("falls back to severity and message without a title", () => {
    expect(renderInlineComment({ path: "a.ts", line: 1, severity: "minor", message: "m" })).toBe("**minor**\n\nm");
  });
});
