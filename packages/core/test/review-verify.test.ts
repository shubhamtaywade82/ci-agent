import { describe, it, expect } from "vitest";
import { evidenceSources, judgeVerification, quoteSupported, stripMargins } from "../src/review-verify.js";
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
  ])("treats a schema violation (%s) as unverifiable", (_label, overrides) => {
    const j = judgeVerification(verdict(overrides), SOURCES);
    expect(j.verdict).toBe("unverifiable");
    expect(j.problem?.startsWith("schema:")).toBe(true);
  });

  it("treats a non-object payload as unverifiable", () => {
    expect(judgeVerification(null, SOURCES)).toMatchObject({ verdict: "unverifiable" });
  });
});
