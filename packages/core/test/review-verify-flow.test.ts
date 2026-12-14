import { describe, it, expect } from "vitest";
import { runReview } from "../src/review.js";
import { runVerification, type VerifyRun } from "../src/review-verify-flow.js";
import { ContextCache, emptyContext, renderContext, type ReviewContext } from "../src/review-context.js";
import { estimateTokens } from "../src/fingerprint.js";
import { buildVerifyUserPrompt } from "../src/review-prompt.js";
import type { ReviewChunk } from "../src/review-chunks.js";
import type { AgentAuditEvent, LlmPort, ReviewFinding } from "../src/types.js";
import { fakeHead } from "./fake-head.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, PR, testManifest } from "./fakes.js";

const SOURCE = "export const a = LIMIT + 1;\n";
const LIMIT_DEF = "export const LIMIT = 3;\n";
const QUOTE = "export const a = LIMIT + 1;";
const REDACT = ["**/.env*", "**/*secret*", "**/credentials*"];

const CHUNK: ReviewChunk = {
  id: "0123456789ab",
  path: "src/a.ts",
  label: "src/a.ts",
  content: "diff of src/a.ts\n@@ -0,0 +1,1 @@\n+   1 | export const a = LIMIT + 1;",
};
const CANDIDATE: ReviewFinding = { path: "src/a.ts", line: 1, quote: QUOTE, severity: "major", message: "LIMIT is not defined here" };
const CONTEXT: ReviewContext = { ...emptyContext("src/a.ts"), files: [{ path: "src/a.ts", content: SOURCE, complete: true }] };

/** Answers the verifier's calls in order. Each answer is a function of the prompt it receives. */
class Scripted implements LlmPort {
  users: string[] = [];
  constructor(private readonly answers: Array<(user: string) => unknown>) {}
  async structured<T>(input: { user: string }): Promise<T> {
    this.users.push(input.user);
    const answer = this.answers.shift();
    if (answer === undefined) throw new Error("Scripted: unexpected extra call");
    return answer(input.user) as T;
  }
}

/** A verdict that confirms by quoting the candidate's own line, unless overridden. */
const verdict = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  verdict: "confirmed",
  reason: "checked against the shown code",
  evidence: [{ path: "src/a.ts", quote: QUOTE }],
  absence: [],
  requests: [],
  ...overrides,
});

function setup(
  files: Record<string, string>,
  verifier: LlmPort,
  options: { take?: () => boolean; maxInputTokens?: number; failing?: Record<string, number> } = {},
) {
  const { host, reads } = fakeHead(files, options.failing);
  const logged: Array<{ event: AgentAuditEvent["event"]; detail?: Record<string, unknown> }> = [];
  const run: VerifyRun = {
    pr: PR,
    cache: new ContextCache(host, PR.headSha),
    verifier,
    redactPaths: REDACT,
    maxInputTokens: options.maxInputTokens ?? 30_000,
    take: options.take ?? (() => true),
    log: async (event, extra) => {
      logged.push({ event, detail: extra.detail });
    },
  };
  return { run, reads, logged };
}

describe("runVerification", () => {
  it("asks once, and returns the verdict, when the answer requests no files", async () => {
    const verifier = new Scripted([() => verdict({})]);
    const { run } = setup({ "src/a.ts": SOURCE }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({ verdict: "confirmed" });
    expect(verifier.users).toHaveLength(1);
    expect(verifier.users[0]).toContain("requests: [{path}]");
  });

  it("reads the requested file and judges again on it; the second answer is final", async () => {
    const verifier = new Scripted([
      () => verdict({ verdict: "unverifiable", reason: "LIMIT is defined elsewhere", requests: [{ path: "src/types.ts" }] }),
      () => verdict({ evidence: [{ path: "src/types.ts", quote: "export const LIMIT = 3;" }], requests: [{ path: "src/other.ts" }] }),
    ]);
    const { run, reads, logged } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF, "src/other.ts": "export const x = 1;\n" }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({ verdict: "confirmed" });
    expect(verifier.users).toHaveLength(2);
    expect(verifier.users[1]).toContain("=== FILE src/types.ts (complete) ===");
    expect(verifier.users[1]).toContain("This is the final answer for this candidate");
    expect(reads).toContain("src/types.ts");
    expect(reads).not.toContain("src/other.ts");
    expect(logged.filter((e) => e.event === "llm-request").map((e) => e.detail?.round)).toEqual([1, 2]);
  });

  it("keeps the first verdict, and makes no second call, when every requested file is missing", async () => {
    const verifier = new Scripted([() => verdict({ verdict: "refuted", requests: [{ path: "src/nope.ts" }] })]);
    const { run, reads } = setup({ "src/a.ts": SOURCE }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({ verdict: "refuted" });
    expect(verifier.users).toHaveLength(1);
    expect(reads).toContain("src/nope.ts");
  });

  it("withholds the verdict when a requested file cannot be fetched", async () => {
    const verifier = new Scripted([() => verdict({ requests: [{ path: "src/types.ts" }] })]);
    const { run } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier, { failing: { "src/types.ts": 500 } });
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({
      verdict: "unverifiable",
      problem: "evidence request not answered (unavailable)",
    });
    expect(verifier.users).toHaveLength(1);
  });

  it("never reads a redacted file, and names it as not sent", async () => {
    const verifier = new Scripted([
      () => verdict({ requests: [{ path: "config/.env.local" }, { path: "src/types.ts" }] }),
      () => verdict({ verdict: "unverifiable" }),
    ]);
    const { run, reads } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF, "config/.env.local": "TOKEN=1\n" }, verifier);
    await runVerification(run, CHUNK, CONTEXT, CANDIDATE);
    expect(reads).not.toContain("config/.env.local");
    expect(verifier.users[1]).toContain("Requested but named and not sent (dataPolicy.redactPaths): config/.env.local");
    expect(verifier.users[1]).not.toContain("TOKEN=1");
  });

  it("reads a requested .js name at its .ts source, and says which file it is", async () => {
    const verifier = new Scripted([
      () => verdict({ requests: [{ path: "src/types.js" }] }),
      () => verdict({ evidence: [{ path: "src/types.ts", quote: "export const LIMIT = 3;" }] }),
    ]);
    const { run, reads } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({ verdict: "confirmed" });
    expect(verifier.users[1]).toContain("=== FILE src/types.ts (complete) ===");
    expect(verifier.users[1]).toContain("Requested under another name (the file after the arrow): src/types.js -> src/types.ts");
    expect(reads).toContain("src/types.ts");
  });

  it("notes a request for a file already shown, and reads only the new file", async () => {
    const verifier = new Scripted([
      () => verdict({ requests: [{ path: "src/a.ts" }, { path: "src/types.ts" }] }),
      () => verdict({ verdict: "refuted" }),
    ]);
    const { run, reads } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({ verdict: "refuted" });
    expect(verifier.users[1]).toContain("Requested but already shown or repeated: src/a.ts");
    expect(reads).toContain("src/types.ts");
  });

  it("withholds the verdict when the run has no call left for the second answer", async () => {
    const verifier = new Scripted([() => verdict({ requests: [{ path: "src/types.ts" }] })]);
    const { run, logged } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier, { take: () => false });
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({
      verdict: "unverifiable",
      problem: "evidence request not answered (budget)",
    });
    expect(verifier.users).toHaveLength(1);
    expect(logged.find((e) => e.event === "llm-reject")?.detail).toMatchObject({ problem: "evidence request not answered (budget)" });
  });

  it("withholds the verdict when the second prompt would not fit the input limit", async () => {
    const limit = estimateTokens(buildVerifyUserPrompt(PR, CHUNK, CANDIDATE, renderContext(CONTEXT)));
    const verifier = new Scripted([() => verdict({ requests: [{ path: "src/types.ts" }] })]);
    const { run } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier, { maxInputTokens: limit });
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({
      verdict: "unverifiable",
      problem: "evidence request not answered (size)",
    });
    expect(verifier.users).toHaveLength(1);
  });

  it("fails the chunk when the second call fails in transport", async () => {
    const verifier = new Scripted([
      () => verdict({ requests: [{ path: "src/types.ts" }] }),
      () => {
        throw new Error("503 provider unavailable");
      },
    ]);
    const { run } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toMatchObject({
      transport: true,
      error: expect.stringContaining("503 provider unavailable"),
    });
  });

  it("checks the absence the second answer declares, as it checks the first", async () => {
    const verifier = new Scripted([
      () => verdict({ requests: [{ path: "src/types.ts" }] }),
      () => verdict({ absence: [{ path: "src/types.ts" }] }),
    ]);
    const { run } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier);
    expect(await runVerification(run, CHUNK, CONTEXT, CANDIDATE)).toEqual({
      verdict: "unverifiable",
      problem: "absence not established for src/types.ts (present)",
    });
  });

  it("takes no second look when the first answer breaks the schema", async () => {
    const verifier = new Scripted([() => verdict({ requests: "src/types.ts" })]);
    const { run } = setup({ "src/a.ts": SOURCE, "src/types.ts": LIMIT_DEF }, verifier);
    const judged = await runVerification(run, CHUNK, CONTEXT, CANDIDATE);
    expect(judged).toMatchObject({ verdict: "unverifiable" });
    expect((judged as { problem?: string }).problem?.startsWith("schema:")).toBe(true);
    expect(verifier.users).toHaveLength(1);
  });
});

function addFile(path: string, lines: string[]): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
}

describe("evidence requests through the review run", () => {
  it("posts a candidate that the second answer confirms on a file the first answer asked for", async () => {
    const host = new FakeRepoHost();
    host.prs.set(PR.number, PR);
    host.diffs.set(PR.number, addFile("src/a.ts", [QUOTE]));
    host.files.set("src/a.ts", SOURCE);
    host.files.set("src/types.ts", LIMIT_DEF);
    const llm = new FakeLlm();
    llm.queue.push({ findings: [{ path: "src/a.ts", line: 1, quote: QUOTE, severity: "major", message: "LIMIT is undefined" }], summary: "one" });
    const verifier = new Scripted([
      () => verdict({ verdict: "unverifiable", reason: "LIMIT is defined in src/types.ts", requests: [{ path: "src/types.ts" }] }),
      () => verdict({ evidence: [{ path: "src/types.ts", quote: "export const LIMIT = 3;" }] }),
    ]);
    const r = await runReview(PR, { host, llm, audit: new InMemoryAudit(), manifest: testManifest(), verifier });
    expect(r.coverage?.verification).toEqual({ confirmed: 1, refuted: 0, unverifiable: 0, notVerified: 0 });
    expect(host.reviews[0]!.review.comments.map((c) => c.line)).toEqual([1]);
  });
});
