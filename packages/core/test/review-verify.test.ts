import { describe, it, expect } from "vitest";
import { conformsToSchema, evidenceSources, judgeVerification, listedPaths, quoteSupported, stripMargins, type AbsenceStatus } from "../src/review-verify.js";
import type { ReviewChunk } from "../src/review-chunks.js";

/** A chunk as the diff renderer writes it: numbered added and context rows, an unnumbered removed row. */
const CHUNK: ReviewChunk = {
  id: "0123456789ab",
  path: "src/a.ts",
  label: "src/a.ts",
  content: [
    "diff of src/a.ts",
    "@@ -10,2 +10,3 @@",
    "    11 | function f() {",
    "- ---- | return a - b;",
    "+   12 | const x = 1;",
  ].join("\n"),
};

const SOURCES = evidenceSources(CHUNK, []);

const verdict = (overrides: Record<string, unknown>) => ({
  verdict: "confirmed",
  reason: "checked against the shown code",
  evidence: [{ path: "src/a.ts", quote: "const x = 1;" }],
  absence: [],
  requests: [],
  ...overrides,
});

describe("stripMargins", () => {
  it("removes the margin from numbered, context and removed rows and keeps other lines", () => {
    expect(stripMargins(CHUNK.content)).toBe(
      ["diff of src/a.ts", "@@ -10,2 +10,3 @@", "function f() {", "return a - b;", "const x = 1;"].join("\n"),
    );
  });
});

describe("quoteSupported", () => {
  it("matches whitespace-insensitively", () => {
    expect(quoteSupported("const x = 1;", ["const   x =\n  1;"])).toBe(true);
  });

  it("rejects a quote shorter than the minimum even when it is present", () => {
    expect(quoteSupported("x = 1", ["x = 1;"])).toBe(false);
  });

  it("rejects a quote that no source contains", () => {
    expect(quoteSupported("return a * b;", ["return a + b;"])).toBe(false);
  });

  it("matches a quote that drops the comment marker opening a wrapped line", () => {
    const source = "  // A timer is retired only after the state that retires it is stored. A failed write\n  // then leaves the timer armed and the state still polling, so the two still agree.";
    const quote = "// A timer is retired only after the state that retires it is stored. A failed write then leaves the timer armed and the state still polling, so the two still agree.";
    expect(quoteSupported(quote, [source])).toBe(true);
  });

  it("matches a declaration the quote reflows onto one line, without its trailing comma", () => {
    const source = "export async function read(\n  statePath: string,\n  featureId: string,\n): Promise<Result<Checkpoint>> {";
    expect(quoteSupported("export async function read(statePath: string, featureId: string): Promise<Result<Checkpoint>>", [source])).toBe(true);
  });

  it("still rejects a quote that changes a word, drops a word, or drops an operator on a wrapped line", () => {
    const comment = "  // A failed write then leaves the timer armed\n  // and the state still polling.";
    expect(quoteSupported("// A failed write then leaves the timer disarmed and the state still polling.", [comment])).toBe(false);
    expect(quoteSupported("// A failed write leaves the timer armed and the state still polling.", [comment])).toBe(false);
    expect(quoteSupported("const total = price 2;", ["const total = price\n  * 2;"])).toBe(false);
  });

  it("matches a quote ending in a comma when the source has that comma before a closing brace", () => {
    const source = "const cfg = {\n  governance: { status: 'partial', reason: GOVERNANCE_REASON, items: governance },\n};";
    expect(quoteSupported("governance: { status: 'partial', reason: GOVERNANCE_REASON, items: governance },", [source])).toBe(true);
  });
});

describe("evidenceSources", () => {
  it("lets a path quote from both the chunk and the shown file of that path", () => {
    const sources = evidenceSources(CHUNK, [{ path: "src/a.ts", content: "export const full = true;", complete: true }]);
    expect(sources.get("src/a.ts")).toHaveLength(2);
    expect(quoteSupported("export const full = true;", sources.get("src/a.ts") ?? [])).toBe(true);
  });
});

describe("judgeVerification", () => {
  it("accepts a confirmed verdict whose evidence appears in the cited source", () => {
    expect(judgeVerification(verdict({}), SOURCES)).toEqual({ verdict: "confirmed" });
  });

  it("keeps a refuted verdict when its evidence is supported", () => {
    expect(judgeVerification(verdict({ verdict: "refuted" }), SOURCES)).toEqual({ verdict: "refuted" });
  });

  it("downgrades a verdict whose quote is not in the code it cites", () => {
    const j = judgeVerification(verdict({ evidence: [{ path: "src/a.ts", quote: "const x = 2;" }] }), SOURCES);
    expect(j.verdict).toBe("unverifiable");
    expect(j.problem).toContain("src/a.ts");
  });

  it("downgrades evidence that names a file the verifier was never shown", () => {
    const j = judgeVerification(verdict({ evidence: [{ path: "src/missing.ts", quote: "const x = 1;" }] }), SOURCES);
    expect(j).toMatchObject({ verdict: "unverifiable", problem: "evidence not found verbatim in src/missing.ts" });
  });

  it.each([
    ["no evidence", { evidence: [] }],
    ["an unknown verdict", { verdict: "maybe" }],
    ["an extra property", { confidence: "high" }],
    ["a quote below the minimum length", { evidence: [{ path: "src/a.ts", quote: "x = 1;" }] }],
    ["a missing reason", { reason: undefined }],
    ["a missing absence list", { absence: undefined }],
    ["an absence entry with an extra property", { absence: [{ path: "src/b.ts", why: "gone" }] }],
    ["an empty absence path", { absence: [{ path: "" }] }],
    ["a requests list given as a string", { requests: "src/b.ts" }],
    ["a request entry with an extra property", { requests: [{ path: "src/b.ts", why: "needed" }] }],
    ["more requests than the schema admits", { requests: Array.from({ length: 9 }, (_, i) => ({ path: `src/f${i}.ts` })) }],
    ["a missing requests list", { requests: undefined }],
    ["an absence list given as a string", { absence: "src/b.ts" }],
  ])("treats a schema violation (%s) as unverifiable", (_label, overrides) => {
    const j = judgeVerification(verdict(overrides), SOURCES);
    expect(j.verdict).toBe("unverifiable");
    expect(j.problem?.startsWith("schema:")).toBe(true);
  });

  it("treats a non-object payload as unverifiable", () => {
    expect(judgeVerification(null, SOURCES)).toMatchObject({ verdict: "unverifiable" });
  });
});

describe("judgeVerification absence checks", () => {
  const withStatus = (status: AbsenceStatus) => new Map<string, AbsenceStatus>([["src/b.ts", status]]);
  const declaresB = verdict({ absence: [{ path: "src/b.ts" }] });

  it("keeps a confirmed verdict whose declared absent path is missing at the head", () => {
    expect(judgeVerification(declaresB, SOURCES, withStatus("missing"))).toEqual({ verdict: "confirmed" });
  });

  it("downgrades a verdict whose declared absent path exists at the head", () => {
    expect(judgeVerification(declaresB, SOURCES, withStatus("present"))).toEqual({
      verdict: "unverifiable",
      problem: "absence not established for src/b.ts (present)",
    });
  });

  it.each(["unavailable", "invalid"] as const)("downgrades a declared absent path whose status is %s", (status) => {
    expect(judgeVerification(declaresB, SOURCES, withStatus(status))).toEqual({
      verdict: "unverifiable",
      problem: `absence not established for src/b.ts (${status})`,
    });
  });

  it("downgrades a declared absent path that was never checked", () => {
    expect(judgeVerification(declaresB, SOURCES)).toEqual({
      verdict: "unverifiable",
      problem: "absence not established for src/b.ts (unchecked)",
    });
  });

  it("holds every declared absent path to the rule, not only the first", () => {
    const checks = new Map<string, AbsenceStatus>([
      ["src/b.ts", "missing"],
      ["src/c.ts", "present"],
    ]);
    const raw = verdict({ absence: [{ path: "src/b.ts" }, { path: "src/c.ts" }] });
    expect(judgeVerification(raw, SOURCES, checks).problem).toBe("absence not established for src/c.ts (present)");
  });

  it("holds a refuted verdict to the same rule", () => {
    const raw = verdict({ verdict: "refuted", absence: [{ path: "src/b.ts" }] });
    expect(judgeVerification(raw, SOURCES, withStatus("present"))).toMatchObject({ verdict: "unverifiable" });
  });

  it("needs no check when the verdict declares no absence", () => {
    expect(judgeVerification(verdict({}), SOURCES)).toEqual({ verdict: "confirmed" });
  });

  it("reports a bad quote before an absence problem", () => {
    const raw = verdict({ evidence: [{ path: "src/a.ts", quote: "const x = 2;" }], absence: [{ path: "src/b.ts" }] });
    expect(judgeVerification(raw, SOURCES, withStatus("present")).problem).toBe("evidence not found verbatim in src/a.ts");
  });
});

describe("evidence requests in the verdict", () => {
  it("accepts up to eight requests, and rejects a verdict with no requests list", () => {
    expect(conformsToSchema(verdict({ requests: Array.from({ length: 8 }, (_, i) => ({ path: `src/f${i}.ts` })) }))).toBe(true);
    expect(conformsToSchema(verdict({ requests: undefined }))).toBe(false);
  });

  it("lists the paths under a key in order, skipping malformed entries", () => {
    expect(listedPaths({ requests: [{ path: "src/b.ts" }, null, { path: 3 }, "src/c.ts", { path: "src/d.ts" }] }, "requests")).toEqual([
      "src/b.ts",
      "src/d.ts",
    ]);
    expect(listedPaths({ requests: "src/b.ts" }, "requests")).toEqual([]);
    expect(listedPaths(null, "absence")).toEqual([]);
  });
});
