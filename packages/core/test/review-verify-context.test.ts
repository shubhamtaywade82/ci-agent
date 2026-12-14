import { describe, it, expect } from "vitest";
import { ContextCache, emptyContext, renderContext, type ReviewContext } from "../src/review-context.js";
import { verifierView } from "../src/review-verify-context.js";
import { fakeHead } from "./fake-head.js";

const prompt = (context: ReviewContext): string => `CANDIDATE\n${renderContext(context)}`;

/** The reviewer's cut of a file: its first part, flagged as truncated. */
const cut = (path: string, head: string): ReviewContext => ({
  ...emptyContext(path),
  files: [{ path, content: head, complete: false }],
});

/** The reviewer saw `shown`; the head serves `files`. Returns the verifier's view and every read made. */
async function run(
  files: Record<string, string>,
  shown: ReviewContext,
  options: { redactPaths?: string[]; maxInputTokens?: number; failing?: Record<string, number> } = {},
) {
  const { host, reads } = fakeHead(files, options.failing);
  const view = await verifierView({
    cache: new ContextCache(host, "sha"),
    cited: shown.path,
    context: shown,
    redactPaths: options.redactPaths ?? [],
    maxInputTokens: options.maxInputTokens ?? 30_000,
    prompt,
  });
  return { view, reads };
}

const UNSERVED: Array<[string, Record<string, number>]> = [
  ["missing at the head", {}],
  ["unreadable at the head", { "src/a.ts": 503 }],
];

describe("verifierView", () => {
  it("shows the complete cited file, including the part the reviewer's cut left out", async () => {
    const full = `export const counter = 0;\n${"// filler\n".repeat(400)}// Intent: the reset is deliberate.\n`;
    const { view } = await run({ "src/a.ts": full }, cut("src/a.ts", full.slice(0, 200)));
    expect(view.cited).toBe("complete");
    expect(view.user).toContain("=== FILE src/a.ts (complete) ===");
    expect(view.user).toContain("// Intent: the reset is deliberate.");
    expect(view.context.files).toEqual([{ path: "src/a.ts", content: full, complete: true }]);
  });

  it("keeps the reviewer's other files after the cited one, without repeating the cited file", async () => {
    const shown: ReviewContext = {
      ...emptyContext("src/a.ts"),
      files: [
        { path: "src/a.ts", content: "const a = 1;\n", complete: true },
        { path: "src/lib.ts", content: "export const LIB = 1;\n", complete: true },
      ],
    };
    const { view } = await run({ "src/a.ts": "const a = 1;\n", "src/lib.ts": "export const LIB = 1;\n" }, shown);
    expect(view.cited).toBe("complete");
    expect(view.context.files.map((f) => f.path)).toEqual(["src/a.ts", "src/lib.ts"]);
  });

  it("adds the cited file when the reviewer's context did not include it", async () => {
    const { view } = await run({ "src/a.ts": "export const a = 1;\n" }, emptyContext("src/a.ts"));
    expect(view.cited).toBe("complete");
    expect(view.context.files).toEqual([{ path: "src/a.ts", content: "export const a = 1;\n", complete: true }]);
  });

  it("falls back to the reviewer's view when the complete file would exceed the input limit", async () => {
    const shown = cut("src/a.ts", "head");
    const { view } = await run({ "src/a.ts": "x".repeat(40_000) }, shown, { maxInputTokens: 1_000 });
    expect(view.cited).toBe("over-budget");
    expect(view.context).toBe(shown);
    expect(view.user).toBe(prompt(shown));
  });

  it("never reads or sends a redacted cited file", async () => {
    const { view, reads } = await run({ "src/secret.ts": "export const KEY = 'do-not-send';\n" }, emptyContext("src/secret.ts"), {
      redactPaths: ["**/*secret*"],
    });
    expect(view.cited).toBe("not-shown");
    expect(view.user).not.toContain("do-not-send");
    expect(reads).toEqual([]);
  });

  it.each(UNSERVED)("does not show a cited file that is %s, and falls back to the reviewer's view", async (_label, failing) => {
    const shown = cut("src/a.ts", "head");
    const { view } = await run({}, shown, { failing });
    expect(view.cited).toBe("not-shown");
    expect(view.context).toBe(shown);
    expect(view.user).toBe(prompt(shown));
  });
});
