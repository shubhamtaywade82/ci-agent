import { describe, it, expect } from "vitest";
import {
  ContextCache,
  buildChunkContext,
  candidatePaths,
  contextBudget,
  extractRelativeImports,
  renderContext,
  resolveRelative,
  emptyContext,
  type ContextRequest,
} from "../src/review-context.js";
import { FakeRepoHost } from "./fakes.js";

/** Chunk text for a changed file with one added line, as the diff renderer produces it. */
const ADDED_CHUNK = "diff of src/a.ts\n@@ -0,0 +1,1 @@\n+    1 | export const a = 1;";
const DELETION_CHUNK = "diff of src/a.ts\n@@ -1,1 +0,0 @@\n- ---- | export const a = 1;";

class CountingHost extends FakeRepoHost {
  reads: string[] = [];
  override async getFile(path: string, ref: string): Promise<string> {
    this.reads.push(path);
    return super.getFile(path, ref);
  }
}

/** Fails with a given status for one path, as a 5xx or a rate limit would. */
class FailingHost extends FakeRepoHost {
  constructor(
    private readonly failingPath: string,
    private readonly status: number,
  ) {
    super();
  }
  override async getFile(path: string, ref: string): Promise<string> {
    if (path === this.failingPath) throw Object.assign(new Error(`status ${this.status}`), { status: this.status });
    return super.getFile(path, ref);
  }
}

function request(host: FakeRepoHost, overrides: Partial<ContextRequest> = {}): ContextRequest {
  return {
    cache: new ContextCache(host, "head-sha"),
    path: "src/a.ts",
    chunkContent: ADDED_CHUNK,
    redactPaths: ["**/*secret*"],
    budgetChars: 10_000,
    ...overrides,
  };
}

describe("extractRelativeImports", () => {
  it("reads relative specifiers from every import form and ignores package specifiers", () => {
    const source = [
      "import x from './a';",
      'import { y } from "../b/c.js";',
      "export * from './d';",
      "export { e } from './e';",
      "const f = require('./f');",
      "const g = await import('./g');",
      "import './side-effect';",
      "import pkg from 'lodash';",
    ].join("\n");
    expect(extractRelativeImports(source)).toEqual(["./a", "../b/c.js", "./d", "./e", "./f", "./g", "./side-effect"]);
  });

  it("caps the number of specifiers read from one file", () => {
    const source = Array.from({ length: 40 }, (_, i) => `import './m${i}';`).join("\n");
    expect(extractRelativeImports(source)).toHaveLength(20);
  });
});

describe("resolveRelative and candidatePaths", () => {
  it("resolves against the importing file's directory", () => {
    expect(resolveRelative("packages/core/src/review.ts", "./review-chunks.js")).toBe("packages/core/src/review-chunks.js");
    expect(resolveRelative("a/b/c.ts", "../x")).toBe("a/x");
    expect(resolveRelative("src/a.ts", "./sub/../b")).toBe("src/b");
  });

  it("refuses a specifier that climbs above the repository root", () => {
    expect(resolveRelative("a.ts", "../x")).toBeUndefined();
  });

  it("maps a .js specifier to its TypeScript source first", () => {
    expect(candidatePaths("src/lib.js").slice(0, 2)).toEqual(["src/lib.js", "src/lib.ts"]);
  });

  it("probes .ts, .d.ts and index files for an extensionless specifier", () => {
    const paths = candidatePaths("src/dir");
    expect(paths[0]).toBe("src/dir.ts");
    expect(paths).toContain("src/dir.d.ts");
    expect(paths).toContain("src/dir/index.ts");
  });

  it("tries only the exact path for a non-source extension", () => {
    expect(candidatePaths("src/data.json")).toEqual(["src/data.json"]);
  });
});

describe("buildChunkContext", () => {
  it("includes the changed file and the file it imports, both complete", async () => {
    const host = new FakeRepoHost();
    host.files.set("src/a.ts", "import { LIB } from './lib.js';\nexport const a = LIB + 1;\n");
    host.files.set("src/lib.ts", "export const LIB = 41;\n");
    const ctx = await buildChunkContext(request(host));
    expect(ctx.files.map((f) => [f.path, f.complete])).toEqual([
      ["src/a.ts", true],
      ["src/lib.ts", true],
    ]);
    expect(ctx.unresolved).toEqual([]);
  });

  it("reports an import as unresolved only when every candidate answers 404", async () => {
    const host = new FakeRepoHost();
    host.files.set("src/a.ts", "import { X } from './nope';\n");
    const ctx = await buildChunkContext(request(host));
    expect(ctx.unresolved).toEqual(["./nope"]);
    expect(ctx.unavailable).toEqual([]);
  });

  it("reports a non-404 failure as unavailable, never as missing", async () => {
    const host = new FailingHost("src/lib.ts", 502);
    host.files.set("src/a.ts", "import { LIB } from './lib.js';\n");
    host.files.set("src/lib.ts", "export const LIB = 1;\n");
    const ctx = await buildChunkContext(request(host));
    expect(ctx.unavailable).toEqual(["./lib.js"]);
    expect(ctx.unresolved).toEqual([]);
  });

  it("names a redacted import without sending its content", async () => {
    const host = new FakeRepoHost();
    host.files.set("src/a.ts", "import { TOKEN } from './secret-keys';\n");
    host.files.set("src/secret-keys.ts", "export const TOKEN = 'never-send-this';\n");
    const ctx = await buildChunkContext(request(host));
    expect(ctx.redacted).toEqual(["src/secret-keys.ts"]);
    expect(ctx.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(renderContext(ctx)).not.toContain("never-send-this");
  });

  it("does not send a changed file that matches redactPaths", async () => {
    const host = new FakeRepoHost();
    host.files.set("src/secret-a.ts", "export const K = 'never-send-this';\n");
    const ctx = await buildChunkContext(request(host, { path: "src/secret-a.ts", chunkContent: ADDED_CHUNK }));
    expect(ctx.files).toEqual([]);
    expect(ctx.redacted).toEqual(["src/secret-a.ts"]);
  });

  it("flags a changed file missing at the head as unavailable when the chunk adds lines", async () => {
    const ctx = await buildChunkContext(request(new FakeRepoHost()));
    expect(ctx.unavailable).toEqual(["src/a.ts"]);
  });

  it("treats a missing file as a plain deletion when the chunk adds nothing", async () => {
    const ctx = await buildChunkContext(request(new FakeRepoHost(), { chunkContent: DELETION_CHUNK }));
    expect(ctx.files).toEqual([]);
    expect(ctx.unavailable).toEqual([]);
  });

  it("truncates the file that partly fits, omits files with no room, and keeps later files that still fit", async () => {
    const host = new FakeRepoHost();
    host.files.set("src/a.ts", "import './lib.js';\nimport './tiny.js';\nexport const a = 1;\n");
    host.files.set("src/lib.ts", Array.from({ length: 600 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    host.files.set("src/tiny.ts", "export const t = 1;\n");

    const partial = await buildChunkContext(request(host, { budgetChars: 4_000 }));
    expect(partial.files.map((f) => [f.path, f.complete])).toEqual([
      ["src/a.ts", true],
      ["src/lib.ts", false],
    ]);
    expect(partial.files[1]!.content).toContain("truncated to fit the context budget");

    const tight = await buildChunkContext(request(host, { budgetChars: 400 }));
    expect(tight.files.map((f) => f.path)).toEqual(["src/a.ts", "src/tiny.ts"]);
    expect(tight.omitted).toEqual(["src/lib.ts"]);
  });

  it("reads each head file once per run, however many chunks import it", async () => {
    const host = new CountingHost();
    host.files.set("src/a.ts", "import './lib.js';\n");
    host.files.set("src/b.ts", "import './lib.js';\n");
    host.files.set("src/lib.ts", "export const LIB = 1;\n");
    const cache = new ContextCache(host, "head-sha");
    await buildChunkContext(request(host, { cache, path: "src/a.ts" }));
    await buildChunkContext(request(host, { cache, path: "src/b.ts" }));
    expect(host.reads.filter((p) => p === "src/lib.ts")).toHaveLength(1);
  });
});

describe("renderContext and contextBudget", () => {
  it("renders nothing when there is nothing to show", () => {
    expect(renderContext(emptyContext("src/a.ts"))).toBe("");
  });

  it("frames each file and names unresolved imports against the changed file", () => {
    const ctx = { ...emptyContext("src/a.ts"), files: [{ path: "src/a.ts", content: "export const a = 1;", complete: true }], unresolved: ["./nope"] };
    const text = renderContext(ctx);
    expect(text).toContain("=== FILE src/a.ts (complete) ===\nexport const a = 1;\n=== END FILE src/a.ts ===");
    expect(text).toContain("Unresolved relative imports of src/a.ts (no file exists at the PR head): ./nope");
  });

  it("sizes the budget from the input limit, the base prompt and the reserve, capped per chunk", () => {
    expect(contextBudget(1_000, 30_000)).toBe(36_000);
    expect(contextBudget(1_000, 2_000)).toBe(3_000);
    expect(contextBudget(10_000, 1_000)).toBe(0);
  });
});
