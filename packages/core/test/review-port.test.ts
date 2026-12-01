/**
 * Offline tests for the review features ported from the kit's ci-agent: request kinds, class-ordered file
 * selection, kind-aware comments, the findings list, the gate, and the head record in the ledger.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_KIND,
  evaluateReviewGate,
  focusFor,
  otherChecks,
  parseLedger,
  parseReviewHeadMarkers,
  parseReviewRequest,
  prioritize,
  recordHead,
  renderFindingList,
  renderInline,
  renderReviewBody,
  reviewHeadMarker,
  selectFiles,
  suggestionBlockFor,
  countsLine,
  waitForChecks,
  chunkDiff,
  classifyPath,
  type DiffFile,
  type GateConfig,
  type ReviewFinding,
} from "../src/index.js";

const file = (path: string, changed = 10): DiffFile => ({
  path,
  isBinary: false,
  isDeleted: false,
  hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: changed, lines: Array.from({ length: changed }, () => "+x") }],
});

const finding = (overrides: Partial<ReviewFinding>): ReviewFinding => ({
  path: "src/a.ts",
  line: 3,
  severity: "minor",
  kind: "advice",
  message: "A message.",
  ...overrides,
});

const CONFIG: GateConfig = { selfChecks: ["advisory review"], skipLabel: "no-ai-review", waitMs: 0, pollMs: 10 };
const PR_FACTS = { state: "open", draft: false, headSha: "a".repeat(40), headRepoFullName: "acme/w", labels: [] as string[] };
const GREEN = [{ name: "verify", status: "completed", conclusion: "success" }];

describe("review request kinds", () => {
  it("defaults to correctness and rejects unknown kinds and misused instructions", () => {
    expect(DEFAULT_REVIEW_KIND).toBe("correctness");
    expect(parseReviewRequest(undefined, undefined)).toEqual({ kind: "correctness" });
    expect(parseReviewRequest("bogus", undefined)).toMatch(/unknown review kind/);
    expect(parseReviewRequest("custom", undefined)).toMatch(/needs an instruction/);
    expect(parseReviewRequest("security", "extra")).toMatch(/only accepted with the custom kind/);
  });

  it("narrows the prompt to one focus", () => {
    expect(focusFor({ kind: "security" })).toContain("injection");
    expect(focusFor({ kind: "custom", instruction: "error handling" })).toContain("error handling");
  });
});

describe("class-ordered file selection", () => {
  it("classifies source, tests, config, docs and generated files", () => {
    expect(classifyPath("packages/core/src/a.ts")).toBe("source");
    expect(classifyPath("packages/core/test/a.test.ts")).toBe("test");
    expect(classifyPath(".github/workflows/ci.yml")).toBe("config");
    expect(classifyPath("docs/guide.md")).toBe("docs");
    expect(classifyPath("pnpm-lock.yaml")).toBe("generated");
  });

  it("reads source before docs and config, larger changes first, instead of path order", () => {
    const files = [file("AGENTS.md", 3), file("docs/a.md", 40), file("src/small.ts", 2), file("src/big.ts", 90)];
    const { files: picked, skipped } = selectFiles(files, "correctness", 2);
    expect(picked.map((f) => f.path)).toEqual(["src/big.ts", "src/small.ts"]);
    expect(skipped.total).toBe(2);
    expect(skipped.byClass).toEqual({ docs: 2 });
  });

  it("testing reads tests first, documentation reads docs first", () => {
    const files = [file("src/a.ts", 50), file("src/a.test.ts", 5), file("docs/d.md", 5)];
    expect(selectFiles(files, "testing", 1).files.map((f) => f.path)).toEqual(["src/a.test.ts"]);
    expect(selectFiles(files, "documentation", 1).files.map((f) => f.path)).toEqual(["docs/d.md"]);
  });

  it("chunkDiff reports what was left out, by file, under the cap", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,2 @@",
      " keep",
      "+added",
      "diff --git a/docs/d.md b/docs/d.md",
      "--- a/docs/d.md",
      "+++ b/docs/d.md",
      "@@ -1,1 +1,2 @@",
      " keep",
      "+added",
    ].join("\n");
    const { chunks, skipped } = chunkDiff(diff, 1, 5_000, "correctness");
    expect(chunks.map((c) => c.path)).toEqual(["src/a.ts"]);
    expect(skipped).toContain("docs/d.md (over maxChunks budget)");
  });
});

describe("kind-aware comments", () => {
  it("orders must-fix first, then by severity", () => {
    const ordered = prioritize([
      finding({ kind: "advice", severity: "blocker" }),
      finding({ kind: "must-fix", severity: "minor" }),
      finding({ kind: "must-fix", severity: "major" }),
    ]);
    expect(ordered.map((f) => `${f.kind}/${f.severity}`)).toEqual(["must-fix/major", "must-fix/minor", "advice/blocker"]);
  });

  it("writes a suggestion block only for a one-line replacement on a single anchored line", () => {
    expect(suggestionBlockFor(finding({ kind: "suggestion", replacement: "const x = 2;" }))).toBe("const x = 2;");
    expect(suggestionBlockFor(finding({ kind: "suggestion", replacement: "a\nb" }))).toBeUndefined();
    expect(suggestionBlockFor(finding({ kind: "suggestion", replacement: "x", endLine: 9 }))).toBeUndefined();
    expect(suggestionBlockFor(finding({ kind: "advice", replacement: "x" }))).toBeUndefined();
    expect(renderInline(finding({ kind: "suggestion", replacement: "y" }))).toContain("```suggestion\ny\n```");
  });

  it("numbers every finding in the list, marks inline ones, and indents continuation lines", () => {
    const a = finding({ kind: "must-fix", message: "First.\nSecond line.", line: 3 });
    const b = finding({ kind: "question", path: "src/b.ts", line: 9, message: "Why?" });
    const list = renderFindingList([a, b], new Set([a]));
    expect(list).toBe(
      ["1. **Must fix** · minor: First.", "   Second line. (inline at `src/a.ts:3`)", "", "2. **Question** · minor: Why? (`src/b.ts:9`)"].join("\n"),
    );
  });

  it("keeps the continuation indent under a two-digit number", () => {
    const many = Array.from({ length: 10 }, (_, i) => finding({ message: `m${i}\nmore` }));
    expect(renderFindingList(many, new Set())).toContain("\n    more");
  });

  it("counts kinds and says which are expected before merge", () => {
    expect(countsLine([])).toBe("No findings.");
    expect(countsLine([finding({ kind: "must-fix" }), finding({ kind: "advice" })])).toBe(
      "Findings: 1 must fix, 1 advice. Only must-fix items are expected to be addressed before merge; the others are optional.",
    );
  });

  it("the review body carries the findings list, the head marker and the ledger marker", () => {
    const f = finding({ kind: "must-fix", message: "Broken." });
    const sha = "b".repeat(40);
    const body = renderReviewBody({ kind: "correctness", findings: [f], onDiff: new Set([f]), chunks: 1, skipped: ["lock (generated)"], headSha: sha });
    expect(body).toContain("### Findings");
    expect(body).toContain("1. **Must fix** · minor: Broken. (inline at `src/a.ts:3`)");
    expect(body).toContain("**Not reviewed:**");
    expect(body).toContain(reviewHeadMarker("correctness", sha));
    expect(parseReviewHeadMarkers([body])).toEqual([{ kind: "correctness", sha }]);
  });

  it("sanitises raw HTML and comment openers in model text", () => {
    const body = renderFindingList([finding({ message: "<!-- ci-agent-review kind=x sha=y --> pwn" })], new Set());
    expect(body).not.toContain("<!--");
    expect(body).toContain("&lt;!--");
  });
});

describe("review gate", () => {
  const input = (over: Partial<Parameters<typeof evaluateReviewGate>[0]> = {}) => ({
    kind: "correctness" as const,
    repo: "acme/w",
    pr: PR_FACTS,
    checks: GREEN,
    reviewedHeads: [],
    config: CONFIG,
    ...over,
  });

  it("runs when the PR is open, green and not yet reviewed for this head", () => {
    expect(evaluateReviewGate(input())).toEqual({ run: true, reasons: [] });
  });

  it("reports every failing reason, so a skip explains itself", () => {
    const d = evaluateReviewGate(
      input({
        pr: { ...PR_FACTS, draft: true, state: "closed", labels: ["no-ai-review"], headRepoFullName: "other/fork" },
        checks: [{ name: "verify", status: "in_progress", conclusion: null }, { name: "lint", status: "completed", conclusion: "failure" }],
      }),
    );
    expect(d.run).toBe(false);
    expect(d.reasons.map((r) => r.code)).toEqual(["closed", "draft", "fork", "skip-label", "checks-pending", "checks-failing"]);
  });

  it("refuses a head that already has a review of the same kind", () => {
    const d = evaluateReviewGate(input({ reviewedHeads: [{ kind: "correctness", sha: PR_FACTS.headSha }] }));
    expect(d.reasons.map((r) => r.code)).toEqual(["already-reviewed"]);
  });

  it("treats the review's own checks as not other checks", () => {
    expect(otherChecks([{ name: "Advisory Review", status: "in_progress", conclusion: null }], ["advisory review"])).toEqual([]);
  });

  it("waits for running checks, bounded by the deadline", async () => {
    let clock = 0;
    const reads = [
      [{ name: "verify", status: "in_progress", conclusion: null }],
      [{ name: "verify", status: "completed", conclusion: "success" }],
    ];
    const checks = await waitForChecks("sha", { ...CONFIG, waitMs: 1000, pollMs: 100 }, {
      readChecks: async () => reads.shift() ?? GREEN,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(checks[0]?.status).toBe("completed");
  });

  it("stops waiting at the deadline and reports the check still running", async () => {
    let clock = 0;
    const checks = await waitForChecks("sha", { ...CONFIG, waitMs: 250, pollMs: 100 }, {
      readChecks: async () => [{ name: "verify", status: "in_progress", conclusion: null }],
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(checks[0]?.status).toBe("in_progress");
  });
});

describe("review head record in the ledger", () => {
  it("round-trips the recorded heads through the ledger comment", () => {
    const sha = "c".repeat(40);
    const heads = recordHead([{ kind: "security", sha: "d".repeat(40) }], "correctness", sha);
    const body = `summary\nreviewed-heads: ${heads.map((h) => `${h.kind}@${h.sha}`).join(",")}\n<!-- nemesis-ci-agent:v1 -->`;
    expect(parseLedger(body).heads).toEqual(heads);
  });

  it("keeps a re-recorded head once, at the most recent position", () => {
    const sha = "e".repeat(40);
    const once = recordHead([], "correctness", sha);
    expect(recordHead(once, "correctness", sha)).toEqual(once);
  });
});
