import { describe, it, expect } from "vitest";
import { absenceChecks, absenceStatus, declaredAbsence, isRepoPath } from "../src/review-absence.js";
import { ContextCache } from "../src/review-context.js";
import { fakeHead } from "./fake-head.js";

describe("isRepoPath", () => {
  it.each(["src/lib.ts", "src/cli/index.ts", ".github/workflows/ci.yml", "packages/core/src/a-b_c@d+e.ts"])("accepts %s", (path) => {
    expect(isRepoPath(path)).toBe(true);
  });

  it("accepts the longest allowed path and rejects one character more", () => {
    expect(isRepoPath("a".repeat(512))).toBe(true);
    expect(isRepoPath("a".repeat(513))).toBe(false);
  });

  it.each(["", "/abs/a.ts", "src//a.ts", "src/a.ts/", "./a.ts", "src/../a.ts", "..", "src/a b.ts", "src/a?b.ts", "src\\a.ts", "src/ünicode.ts"])(
    "rejects %j, a path that could name another route or a malformed file",
    (path) => {
      expect(isRepoPath(path)).toBe(false);
    },
  );
});

describe("declaredAbsence", () => {
  it("reads the declared paths and skips entries that are not paths", () => {
    expect(declaredAbsence({ absence: [{ path: "src/a.ts" }, null, { path: 3 }, "src/b.ts", {}] })).toEqual(["src/a.ts"]);
  });

  it.each([null, {}, { verdict: "confirmed" }, { absence: "src/a.ts" }])("declares nothing for %j", (raw) => {
    expect(declaredAbsence(raw)).toEqual([]);
  });
});

describe("absenceStatus", () => {
  it("is missing when no file the specifier may denote exists at the head", async () => {
    const { host } = fakeHead({ "src/other.ts": "export const o = 1;\n" });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/gone.js")).toBe("missing");
  });

  it("is present when a file the specifier may denote exists", async () => {
    const { host } = fakeHead({ "src/lib.ts": "export const LIB = 1;\n" });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/lib.js")).toBe("present");
  });

  it("is present through a module's index file", async () => {
    const { host } = fakeHead({ "src/cli/index.ts": "export {};\n" });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/cli")).toBe("present");
  });

  it("is missing for a directory with no index file, which is the known limit of a directory claim", async () => {
    const { host } = fakeHead({ "src/cli/run.ts": "export {};\n" });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/cli")).toBe("missing");
  });

  it("is unavailable when a read fails with a server error, even if the other candidates are missing", async () => {
    const { host } = fakeHead({}, { "src/lib.js": 503 });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/lib.js")).toBe("unavailable");
  });

  it("is present when one candidate read fails but another exists", async () => {
    const { host } = fakeHead({ "src/lib.ts": "export const LIB = 1;\n" }, { "src/lib.js": 503 });
    expect(await absenceStatus(new ContextCache(host, "sha"), "src/lib.js")).toBe("present");
  });

  it("is invalid for a path outside plain repository paths, and reads nothing", async () => {
    const { host, reads } = fakeHead({});
    expect(await absenceStatus(new ContextCache(host, "sha"), "../secret.ts")).toBe("invalid");
    expect(reads).toEqual([]);
  });
});

describe("absenceChecks", () => {
  it("maps each declared path to its status once, and declares nothing when the verdict names no path", async () => {
    const { host } = fakeHead({ "src/lib.ts": "export const LIB = 1;\n" });
    const cache = new ContextCache(host, "sha");
    const checks = await absenceChecks(cache, { absence: [{ path: "src/lib.js" }, { path: "src/lib.js" }, { path: "src/gone.ts" }] });
    expect([...checks]).toEqual([
      ["src/lib.js", "present"],
      ["src/gone.ts", "missing"],
    ]);
    expect(await absenceChecks(cache, { verdict: "confirmed" })).toEqual(new Map());
  });

  it("records an invalid path as invalid without reading it", async () => {
    const { host, reads } = fakeHead({});
    const checks = await absenceChecks(new ContextCache(host, "sha"), { absence: [{ path: "../x.ts" }] });
    expect(checks.get("../x.ts")).toBe("invalid");
    expect(reads).toEqual([]);
  });
});
