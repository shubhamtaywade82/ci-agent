import { describe, it, expect } from "vitest";
import { ContextCache } from "../src/review-context.js";
import { MAX_EVIDENCE_REQUESTS, evidenceNotes, resolveRequests } from "../src/review-evidence.js";
import { fakeHead } from "./fake-head.js";

const REDACT = ["**/.env*", "**/*secret*", "**/credentials*"];
const FILES = { "src/a.ts": "a", "src/b.ts": "b", "src/c.ts": "c", "src/d.ts": "d", "src/e.ts": "e", "src/f.ts": "f" };

/** Resolves the paths against an in-memory head, and returns the reads the head served, in order. */
async function resolve(paths: string[], options: { shown?: string[]; failing?: Record<string, number> } = {}) {
  const { host, reads } = fakeHead(FILES, options.failing ?? {});
  const res = await resolveRequests({
    cache: new ContextCache(host, "sha"),
    paths,
    shown: new Set(options.shown ?? []),
    redactPaths: REDACT,
  });
  return { res, reads };
}

describe("resolveRequests", () => {
  it("reads each requested file and sorts the outcomes: found, missing, unavailable", async () => {
    const { res, reads } = await resolve(["src/b.ts", "src/missing.ts", "src/u.ts"], { failing: { "src/u.ts": 500 } });
    expect(res.files).toEqual([{ path: "src/b.ts", content: "b" }]);
    expect(res.missing).toEqual(["src/missing.ts"]);
    expect(res.unavailable).toEqual(["src/u.ts"]);
    expect(reads).toContain("src/missing.ts");
    expect(reads[reads.length - 1]).toBe("src/u.ts");
  });

  it("stops at a failed lookup: a file that may exist under a later name is not read", async () => {
    const { res, reads } = await resolve(["src/u.ts"], { failing: { "src/u.ts": 500 } });
    expect(res.unavailable).toEqual(["src/u.ts"]);
    expect(reads).toEqual(["src/u.ts"]);
  });

  it("resolves a requested .js name to its .ts source, as an import does", async () => {
    const { res, reads } = await resolve(["src/a.js"]);
    expect(res.files).toEqual([{ path: "src/a.ts", content: "a" }]);
    expect(res.aliased).toEqual(["src/a.js -> src/a.ts"]);
    expect(reads).toEqual(["src/a.js", "src/a.ts"]);
  });

  it("reads a file once when it is requested under two names", async () => {
    const { res, reads } = await resolve(["src/a.js", "src/a.ts"]);
    expect(res.files).toHaveLength(1);
    expect(res.repeated).toEqual(["src/a.ts"]);
    expect(reads).toEqual(["src/a.js", "src/a.ts"]);
  });

  it("names a request for a file shown under another name, and reads nothing", async () => {
    const { res, reads } = await resolve(["src/a.js"], { shown: ["src/a.ts"] });
    expect(res.files).toEqual([]);
    expect(res.aliased).toEqual(["src/a.js -> src/a.ts"]);
    expect(reads).toEqual([]);
  });

  it("checks every name a request may resolve to before reading any of them", async () => {
    const { host, reads } = fakeHead(FILES);
    const res = await resolveRequests({
      cache: new ContextCache(host, "sha"),
      paths: ["src/a.js"],
      shown: new Set(),
      redactPaths: ["src/a.ts"],
    });
    expect(res.redacted).toEqual(["src/a.js"]);
    expect(reads).toEqual([]);
  });

  it("never reads a redacted path, and names it", async () => {
    const { res, reads } = await resolve(["config/.env.local", "src/secret-keys.ts"]);
    expect(res.redacted).toEqual(["config/.env.local", "src/secret-keys.ts"]);
    expect(res.files).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("counts entries that are not repository paths, and reads nothing the verifier was shown", async () => {
    const { res, reads } = await resolve(["../x.ts", "/etc/passwd", "src/a.ts"], { shown: ["src/a.ts"] });
    expect(res.invalid).toBe(2);
    expect(res.repeated).toEqual(["src/a.ts"]);
    expect(reads).toEqual([]);
  });

  it("reads a path listed twice once", async () => {
    const { res, reads } = await resolve(["src/b.ts", "src/b.ts"]);
    expect(res.files).toHaveLength(1);
    expect(res.repeated).toEqual(["src/b.ts"]);
    expect(reads).toEqual(["src/b.ts"]);
  });

  it(`reads only the first ${MAX_EVIDENCE_REQUESTS} requests and counts the rest`, async () => {
    const { res, reads } = await resolve(["src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"]);
    expect(MAX_EVIDENCE_REQUESTS).toBe(4);
    expect(reads).toEqual(["src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"]);
    expect(res.overLimit).toBe(1);
  });
});

describe("evidenceNotes", () => {
  it("states what was not shown and why, then the rule for the final answer", async () => {
    const { res } = await resolve(["src/missing.ts", "config/.env.local", "../x.ts"]);
    const notes = evidenceNotes(res);
    expect(notes).toContain("Requested but missing at the PR head: src/missing.ts");
    expect(notes).toContain("Requested but named and not sent (dataPolicy.redactPaths): config/.env.local");
    expect(notes).toContain("Requested entries that are not repository paths: 1");
    expect(notes.endsWith('This is the final answer for this candidate: return "requests": [].')).toBe(true);
  });

  it("names the requests beyond the limit, and leaves out the outcomes that did not occur", async () => {
    const { res } = await resolve(["src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"]);
    const notes = evidenceNotes(res);
    expect(notes).toContain("Requests beyond the limit of 4, not read: 1");
    expect(notes).not.toContain("missing at the PR head");
  });

  it("names a request under another name, with the file it is", async () => {
    const { res } = await resolve(["src/a.js"], { shown: ["src/a.ts"] });
    expect(evidenceNotes(res)).toContain("Requested under another name (the file after the arrow): src/a.js -> src/a.ts");
  });
});
