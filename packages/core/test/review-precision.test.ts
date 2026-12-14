import { describe, it, expect } from "vitest";
import { parseLedger, runReview } from "../src/review.js";
import { partitionDiff } from "../src/review-chunks.js";
import { VERIFICATION_RESULT_SCHEMA } from "../src/review-verify.js";
import type { LlmPort, ReviewFinding } from "../src/types.js";
import { FakeLlm, FakeRepoHost, InMemoryAudit, PR, autoConfirmVerification, testManifest } from "./fakes.js";

const CLEAN = { findings: [], summary: "clean" };

/** A diff that adds `lines` to `path` as new-file lines 1..n. */
function addFile(path: string, lines: string[]): string {
  const body = lines.map((l) => `+${l}`).join("\n");
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
}

const A_LINES = ["import { LIB } from './lib.js';", "export const a = LIB + 1;"];

class CountingHost extends FakeRepoHost {
  reads: string[] = [];
  override async getFile(path: string, ref: string): Promise<string> {
    this.reads.push(path);
    return super.getFile(path, ref);
  }
}

/** Judges each candidate in code. Records what it was asked, so tests can assert on it. */
class VerifierStub implements LlmPort {
  seen: ReviewFinding[] = [];
  constructor(private readonly judge: (candidate: ReviewFinding) => unknown) {}
  async structured<T>(input: { user: string }): Promise<T> {
    const json = /Candidate finding \(JSON\): (.+)/.exec(input.user)?.[1];
    if (json === undefined) throw new Error("VerifierStub: no candidate in the prompt");
    const candidate = JSON.parse(json) as ReviewFinding;
    this.seen.push(candidate);
    return this.judge(candidate) as T;
  }
}

/** Reviewer answers keyed by chunk label, so each chunk can carry its own findings. */
class ReviewByChunk implements LlmPort {
  users: string[] = [];
  constructor(private readonly answers: Record<string, unknown>) {}
  async structured<T>(input: { schema: object; user: string }): Promise<T> {
    if (input.schema === VERIFICATION_RESULT_SCHEMA) return autoConfirmVerification(input.user) as T;
    this.users.push(input.user);
    const label = /Diff chunk — (\S+)/.exec(input.user)?.[1] ?? "?";
    return (this.answers[label] ?? CLEAN) as T;
  }
}

function setup(diff: string, options: { files?: Record<string, string>; maxInputTokens?: number } = {}) {
  const host = new CountingHost();
  host.prs.set(PR.number, PR);
  host.diffs.set(PR.number, diff);
  for (const [path, content] of Object.entries(options.files ?? {})) host.files.set(path, content);
  const manifest = testManifest({ modes: { review: { maxChunks: 6, maxInputTokens: options.maxInputTokens ?? 30_000 } } });
  return { host, audit: new InMemoryAudit(), manifest };
}

const A_QUOTE_IMPORT = "import { LIB } from './lib.js';";
const A_QUOTE_BODY = "export const a = LIB + 1;";

describe("repository context in the review prompt", () => {
  it("shows the changed file and the file it imports, read at the PR head", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n`, "src/lib.ts": "export const LIB = 41;\n" },
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    const user = llm.calls[0]!.user;
    expect(user).toContain("=== FILE src/a.ts (complete) ===");
    expect(user).toContain("=== FILE src/lib.ts (complete) ===");
    expect(user).toContain("export const LIB = 41;");
    expect(user.indexOf("Repository context at the PR head")).toBeGreaterThan(user.indexOf("```diff"));
  });

  it("says which import has no file at the head, so a missing-symbol claim can be checked", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", ["import { X } from './nope';"]), {
      files: { "src/a.ts": "import { X } from './nope';\n" },
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls[0]!.user).toContain("Unresolved relative imports of src/a.ts (no file exists at the PR head): ./nope");
  });

  it("never sends a redacted import's content, but names it", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", ["import { T } from './secret-keys';"]), {
      files: {
        "src/a.ts": "import { T } from './secret-keys';\n",
        "src/secret-keys.ts": "export const T = 'never-send-this-value';\n",
      },
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    const user = llm.calls[0]!.user;
    expect(user).not.toContain("never-send-this-value");
    expect(user).toContain("Named but not sent (dataPolicy.redactPaths): src/secret-keys.ts");
  });

  it("reads a shared import once per run, however many chunks import it", async () => {
    const diff = addFile("src/a.ts", ["import './lib.js';"]) + addFile("src/b.ts", ["import './lib.js';"]);
    const { host, audit, manifest } = setup(diff, {
      files: { "src/a.ts": "import './lib.js';\n", "src/b.ts": "import './lib.js';\n", "src/lib.ts": "export const LIB = 1;\n" },
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toHaveLength(2);
    expect(host.reads.filter((p) => p === "src/lib.ts")).toHaveLength(1);
  });

  it("records what the context held and what the budget withheld in the audit trail", async () => {
    const big = Array.from({ length: 300 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n`, "src/lib.ts": big },
      maxInputTokens: 1_500,
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    const request = audit.eventsOf("llm-request")[0]!;
    expect(request.detail).toMatchObject({ context: { files: 1, omitted: 1 }, contextDropped: false });
  });

  it("sends the chunk without context when context would exceed the input limit", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n` },
      maxInputTokens: 100,
    });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    await runReview(PR, { host, llm, audit, manifest });
    expect(audit.eventsOf("llm-request")[0]!.detail).toMatchObject({ contextDropped: true });
    expect(llm.calls[0]!.user).not.toContain("=== FILE");
  });
});

describe("verification", () => {
  it("posts only the candidates the verifier confirms, and reports the tally in the review body", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n` },
    });
    const llm = new ReviewByChunk({
      "src/a.ts": {
        findings: [
          { path: "src/a.ts", line: 2, quote: A_QUOTE_BODY, severity: "major", message: "real defect" },
          { path: "src/a.ts", line: 1, quote: A_QUOTE_IMPORT, severity: "major", message: "wrong claim" },
        ],
        summary: "two",
      },
    });
    const verifier = new VerifierStub((c) => ({
      verdict: c.message === "real defect" ? "confirmed" : "refuted",
      reason: "checked",
      evidence: [{ path: c.path, quote: A_QUOTE_BODY }],
      absence: [],
      requests: [],
    }));
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(verifier.seen.map((c) => c.message)).toEqual(["real defect", "wrong claim"]);
    expect(host.reviews[0]!.review.comments.map((c) => c.line)).toEqual([2]);
    expect(r.coverage?.verification).toEqual({ confirmed: 1, refuted: 1, unverifiable: 0, notVerified: 0 });
    expect(host.reviews[0]!.review.body).toContain("Verification: 1 confirmed, 1 refuted, 0 unverifiable, 0 not verified (run budget).");
  });

  it("drops a candidate whose cited quote is not in the code", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n` },
    });
    const llm = new ReviewByChunk({
      "src/a.ts": { findings: [{ path: "src/a.ts", line: 2, quote: A_QUOTE_BODY, severity: "major", message: "invented" }], summary: "x" },
    });
    const verifier = new VerifierStub(() => ({
      verdict: "confirmed",
      reason: "trust me",
      evidence: [{ path: "src/a.ts", quote: "const made_up = 1;" }],
      absence: [],
      requests: [],
    }));
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(host.reviews).toHaveLength(0);
    expect(r.coverage?.verification).toMatchObject({ confirmed: 0, unverifiable: 1 });
    const reject = audit.eventsOf("llm-reject").find((e) => e.detail?.stage === "verify");
    expect(reject?.detail).toMatchObject({ problem: "evidence not found verbatim in src/a.ts" });
  });

  it("leaves a chunk uncovered when its verification fails in transport, and posts nothing from it", async () => {
    const diff = addFile("src/a.ts", ["const a = 1;"]) + addFile("src/b.ts", ["const b = 2;"]);
    const { host, audit, manifest } = setup(diff, {
      files: { "src/a.ts": "const a = 1;\n", "src/b.ts": "const b = 2;\n" },
    });
    const llm = new ReviewByChunk({
      "src/a.ts": { findings: [{ path: "src/a.ts", line: 1, quote: "const a = 1;", severity: "major", message: "from a" }], summary: "a" },
      "src/b.ts": { findings: [{ path: "src/b.ts", line: 1, quote: "const b = 2;", severity: "major", message: "from b" }], summary: "b" },
    });
    const verifier = new VerifierStub((c) => {
      if (c.path === "src/a.ts") throw new Error("503 provider unavailable");
      return { verdict: "confirmed", reason: "ok", evidence: [{ path: c.path, quote: "const b = 2;" }], absence: [], requests: [] };
    });
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(r.coverage).toMatchObject({ status: "partial", covered: 1, failed: ["src/a.ts"] });
    expect(host.reviews[0]!.review.comments.map((c) => c.path)).toEqual(["src/b.ts"]);
    expect(parseLedger(host.markerComments.get(PR.number)!.body).reviewedHeads).toEqual([]);
  });

  it("verifies at most 40 candidates per run and counts the rest as not verified", async () => {
    const files = ["a", "b", "c"];
    const diff = files.map((f) => addFile(`src/${f}.ts`, Array.from({ length: 20 }, (_, k) => `export const v${f}${k} = ${k};`))).join("");
    const answers = Object.fromEntries(
      files.map((f) => [
        `src/${f}.ts`,
        {
          findings: Array.from({ length: 20 }, (_, k) => ({
            path: `src/${f}.ts`,
            line: k + 1,
            quote: `export const v${f}${k} = ${k};`,
            severity: "minor",
            message: `issue ${f}-${k}`,
          })),
          summary: f,
        },
      ]),
    );
    const { host, audit, manifest } = setup(diff);
    const llm = new ReviewByChunk(answers);
    const verifier = new VerifierStub((c) => ({ verdict: "confirmed", reason: "ok", evidence: [{ path: c.path, quote: c.quote ?? "" }], absence: [], requests: [] }));
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(verifier.seen).toHaveLength(40);
    expect(host.reviews[0]!.review.comments).toHaveLength(40);
    expect(r.coverage?.verification).toEqual({ confirmed: 40, refuted: 0, unverifiable: 0, notVerified: 20 });
    expect(host.reviews[0]!.review.body).toContain("Verification: 40 confirmed, 0 refuted, 0 unverifiable, 20 not verified (run budget).");
  });
});

describe("verifier absence declarations and the cited file", () => {
  it("downgrades a confirmed candidate when the repository has a path its verdict declares absent", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n`, "src/lib.ts": "export const LIB = 41;\n" },
    });
    const llm = new ReviewByChunk({
      "src/a.ts": { findings: [{ path: "src/a.ts", line: 2, quote: A_QUOTE_BODY, severity: "major", message: "lib is missing" }], summary: "x" },
    });
    const verifier = new VerifierStub(() => ({
      verdict: "confirmed",
      reason: "src/lib.js does not exist",
      evidence: [{ path: "src/a.ts", quote: A_QUOTE_BODY }],
      absence: [{ path: "src/lib.js" }],
      requests: [],
    }));
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(host.reviews).toHaveLength(0);
    expect(r.coverage?.verification).toMatchObject({ confirmed: 0, unverifiable: 1 });
    const reject = audit.eventsOf("llm-reject").find((e) => e.detail?.stage === "verify");
    expect(reject?.detail).toMatchObject({ problem: "absence not established for src/lib.js (present)" });
  });

  it("posts a confirmed candidate whose declared absent path is missing at the head", async () => {
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), {
      files: { "src/a.ts": `${A_LINES.join("\n")}\n` },
    });
    const llm = new ReviewByChunk({
      "src/a.ts": { findings: [{ path: "src/a.ts", line: 2, quote: A_QUOTE_BODY, severity: "major", message: "gone import" }], summary: "x" },
    });
    const verifier = new VerifierStub(() => ({
      verdict: "confirmed",
      reason: "src/gone.js does not exist",
      evidence: [{ path: "src/a.ts", quote: A_QUOTE_BODY }],
      absence: [{ path: "src/gone.js" }],
      requests: [],
    }));
    await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(host.reviews[0]!.review.comments.map((c) => c.line)).toEqual([2]);
  });

  it("shows the verifier the complete cited file, so a comment past the reviewer's cut can refute a claim", async () => {
    const big = `${A_LINES.join("\n")}\n${"// filler\n".repeat(4_000)}// Intent: the counter is reset on purpose.\nexport const counter = 0;\n`;
    const { host, audit, manifest } = setup(addFile("src/a.ts", A_LINES), { files: { "src/a.ts": big } });
    const llm = new ReviewByChunk({
      "src/a.ts": { findings: [{ path: "src/a.ts", line: 2, quote: A_QUOTE_BODY, severity: "major", message: "counter not reset" }], summary: "x" },
    });
    const prompts: string[] = [];
    const verifier: LlmPort = {
      async structured<T>(input: { user: string }): Promise<T> {
        prompts.push(input.user);
        return {
          verdict: "refuted",
          reason: "the comment says the reset is intended",
          evidence: [{ path: "src/a.ts", quote: "// Intent: the counter is reset on purpose." }],
          absence: [],
          requests: [],
        } as T;
      },
    };
    const r = await runReview(PR, { host, llm, audit, manifest, verifier });
    expect(prompts[0]).toContain("Intent: the counter is reset on purpose.");
    expect(audit.eventsOf("llm-request").find((e) => e.detail?.stage === "verify")?.detail).toMatchObject({ cited: "complete" });
    expect(r.coverage?.verification).toMatchObject({ refuted: 1, unverifiable: 0 });
    expect(host.reviews).toHaveLength(0);
  });
});

describe("dataPolicy.sendSourceToCloud gate", () => {
  it("sends nothing to the model when source sharing is not permitted, and records why", async () => {
    const { host, audit } = setup(addFile("src/a.ts", ["export const a = 1;"]));
    const manifest = testManifest({ dataPolicy: { sendSourceToCloud: false } });
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(llm.calls).toHaveLength(0);
    expect(llm.verifyCalls).toHaveLength(0);
    expect(host.reviews).toHaveLength(0);
    expect(r.skipReasons?.map((x) => x.code)).toEqual(["source-not-permitted"]);
    expect(audit.eventsOf("task-skip")[0]?.detail).toMatchObject({ kind: "correctness" });
  });
});

describe("data policy in the diff", () => {
  it("excludes files matching dataPolicy.redactPaths from review, names them, and never sends their lines", async () => {
    const diff = addFile("config/.env.local", ["API_KEY=do-not-send-123"]) + addFile("src/a.ts", ["export const a = 1;"]);
    const { host, audit, manifest } = setup(diff);
    const llm = new FakeLlm();
    llm.queue.push(CLEAN);
    const r = await runReview(PR, { host, llm, audit, manifest });
    expect(r.coverage?.excluded).toContain("config/.env.local (redacted by dataPolicy.redactPaths)");
    expect(llm.calls.some((c) => c.user.includes("do-not-send-123"))).toBe(false);
  });

  it("applies the same redaction rule to the partition directly", () => {
    const diff = addFile("config/.env.local", ["API_KEY=x"]);
    expect(partitionDiff(diff, undefined, "correctness", ["**/.env*"]).excluded).toEqual([
      "config/.env.local (redacted by dataPolicy.redactPaths)",
    ]);
  });
});
