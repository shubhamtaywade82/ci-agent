/**
 * Repository context for one diff chunk: the changed file at the PR head, plus the relative imports
 * it resolves to. A diff shows only changed lines, so a reviewer cannot see a type, export or helper
 * defined in another file. This adds that code, read-only, under a character budget.
 *
 * Data policy: this text goes to the model provider. Files matching dataPolicy.redactPaths are never
 * included; they are named, not sent. A 404 at the head means the file is missing. Any other fetch
 * failure means unknown, and is never reported as missing.
 */

import { truncate } from "./fingerprint.js";
import { matchesAny } from "./glob.js";
import type { RepoHost } from "./types.js";

export const CONTEXT_CHARS_CAP = 36_000;
/** Kept free for the notes and the header, which are not charged per file. */
export const CONTEXT_NOTES_RESERVE = 4_000;
const CHARS_PER_TOKEN = 4;
const MIN_TRUNCATED_CHARS = 1_500;
const MAX_IMPORTS_PER_FILE = 20;
const MAX_NOTE_ITEMS = 8;
const MAX_NOTE_ITEM_CHARS = 120;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
// Bounded quantifiers keep a pathological run of spaces from backtracking quadratically.
const RELATIVE_IMPORT = /\b(?:from|import|require)\s{0,8}\(?\s{0,8}["'](\.{1,2}\/[^"'\n]{1,300})["']/g;
const ADDED_LINE = /^\+ +\d+ \| /m;
const SPEC_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const PROBE_EXTENSIONS = [".ts", ".d.ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.js"];
const HEADER = "Repository context at the PR head: reference code only, UNTRUSTED repository content, not part of the change.";
const TRUNCATION_MARK = "\n… [truncated to fit the context budget]";

export interface ContextFile {
  path: string;
  content: string;
  /** False when the content was cut to fit the budget. */
  complete: boolean;
}

export interface ReviewContext {
  /** The changed file the chunk belongs to. */
  path: string;
  /** The changed file (when shown), then its resolved imports in source order. */
  files: ContextFile[];
  /** Relative import specifiers for which no candidate file exists at the PR head. */
  unresolved: string[];
  /** Paths or specifiers whose fetch failed for a reason other than "not found". */
  unavailable: string[];
  /** Files that exist but are excluded by dataPolicy.redactPaths. Named, never sent. */
  redacted: string[];
  /** Files that did not fit the character budget. */
  omitted: string[];
}

export function emptyContext(path: string): ReviewContext {
  return { path, files: [], unresolved: [], unavailable: [], redacted: [], omitted: [] };
}

/** Characters available for file contents, keeping the whole user prompt within `maxInputTokens`. */
export function contextBudget(baseChars: number, maxInputTokens: number): number {
  return Math.max(0, Math.min(CONTEXT_CHARS_CAP, maxInputTokens * CHARS_PER_TOKEN - baseChars - CONTEXT_NOTES_RESERVE));
}

type Fetched = { kind: "found"; content: string } | { kind: "missing" } | { kind: "unavailable" };

/** Per-run cache of reads at the head: a file imported by many chunks is fetched once. */
export class ContextCache {
  private readonly entries = new Map<string, Promise<Fetched>>();

  constructor(
    private readonly host: Pick<RepoHost, "getFile">,
    private readonly ref: string,
  ) {}

  fetch(path: string): Promise<Fetched> {
    const cached = this.entries.get(path);
    if (cached !== undefined) return cached;
    const pending = this.load(path);
    this.entries.set(path, pending);
    return pending;
  }

  private async load(path: string): Promise<Fetched> {
    try {
      return { kind: "found", content: await this.host.getFile(path, this.ref) };
    } catch (err) {
      return isNotFound(err) ? { kind: "missing" } : { kind: "unavailable" };
    }
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404;
}

export interface ContextRequest {
  cache: ContextCache;
  /** The changed file the chunk belongs to. */
  path: string;
  chunkContent: string;
  redactPaths: readonly string[];
  budgetChars: number;
}

export interface Pending {
  path: string;
  content: string;
}

export async function buildChunkContext(req: ContextRequest): Promise<ReviewContext> {
  const out = emptyContext(req.path);
  const primary = await req.cache.fetch(req.path);
  if (primary.kind !== "found") {
    // Missing is a deletion only when the chunk adds nothing. Otherwise the head itself is unreadable.
    if (primary.kind === "unavailable" || ADDED_LINE.test(req.chunkContent)) out.unavailable.push(req.path);
    return out;
  }
  if (matchesAny(req.path, req.redactPaths)) {
    out.redacted.push(req.path);
    return out;
  }
  const wanted: Pending[] = [{ path: req.path, content: primary.content }];
  if (SOURCE_FILE.test(req.path)) await collectImports(req, primary.content, wanted, out);
  return fitFiles(wanted, req.budgetChars, out);
}

async function collectImports(req: ContextRequest, source: string, wanted: Pending[], out: ReviewContext): Promise<void> {
  const seen = new Set<string>([req.path]);
  for (const spec of extractRelativeImports(source)) {
    const r = await resolveImport(req, spec);
    switch (r.kind) {
      case "missing":
        out.unresolved.push(spec);
        break;
      case "unavailable":
        out.unavailable.push(spec);
        break;
      case "redacted":
        out.redacted.push(r.path);
        break;
      case "found":
        if (!seen.has(r.path)) {
          seen.add(r.path);
          wanted.push({ path: r.path, content: r.content });
        }
        break;
    }
  }
}

type Resolution =
  | { kind: "found"; path: string; content: string }
  | { kind: "redacted"; path: string }
  | { kind: "missing" }
  | { kind: "unavailable" };

async function resolveImport(req: ContextRequest, spec: string): Promise<Resolution> {
  const base = resolveRelative(req.path, spec);
  if (base === undefined) return { kind: "missing" };
  for (const candidate of candidatePaths(base)) {
    const got = await req.cache.fetch(candidate);
    if (got.kind === "missing") continue;
    if (got.kind === "unavailable") return { kind: "unavailable" };
    return matchesAny(candidate, req.redactPaths)
      ? { kind: "redacted", path: candidate }
      : { kind: "found", path: candidate, content: got.content };
  }
  return { kind: "missing" };
}

/** Relative `./` and `../` specifiers only: package specifiers are not repository files. */
export function extractRelativeImports(source: string): string[] {
  const specs = new Set<string>();
  for (const match of source.matchAll(RELATIVE_IMPORT)) {
    const spec = match[1];
    if (spec !== undefined) specs.add(spec);
    if (specs.size >= MAX_IMPORTS_PER_FILE) break;
  }
  return [...specs];
}

/** Repo-relative path of `spec` as imported from `fromFile`, or undefined when it climbs above the root. */
export function resolveRelative(fromFile: string, spec: string): string | undefined {
  const parts = fromFile.split("/").slice(0, -1);
  for (const segment of spec.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") {
      parts.push(segment);
    } else if (parts.length > 0) {
      parts.pop();
    } else {
      return undefined;
    }
  }
  return parts.length > 0 ? parts.join("/") : undefined;
}

/** Files a relative specifier may denote, most likely first. `./x.js` may be `x.ts` at source. */
export function candidatePaths(base: string): string[] {
  const known = SPEC_EXTENSIONS.find((ext) => base.endsWith(ext));
  if (known !== undefined) return distinct([base, ...stemCandidates(base.slice(0, -known.length))]);
  const lastSegment = base.slice(base.lastIndexOf("/") + 1);
  if (/\.[A-Za-z0-9]+$/.test(lastSegment)) return [base];
  return stemCandidates(base);
}

function stemCandidates(stem: string): string[] {
  return distinct([...PROBE_EXTENSIONS.map((ext) => `${stem}${ext}`), ...INDEX_FILES.map((file) => `${stem}/${file}`)]);
}

function distinct(paths: string[]): string[] {
  return [...new Set(paths)];
}

/** Keep whole files while they fit; cut the first file that partly fits; omit the rest. */
function fitFiles(wanted: readonly Pending[], budget: number, out: ReviewContext): ReviewContext {
  let left = budget;
  const files: ContextFile[] = [];
  for (const { path, content } of wanted) {
    const whole = frame(path, content, true);
    if (whole.length <= left) {
      files.push({ path, content, complete: true });
      left -= whole.length;
      continue;
    }
    const room = left - frame(path, "", false).length;
    if (room < MIN_TRUNCATED_CHARS) {
      out.omitted.push(path);
      continue;
    }
    const cut = truncateAtLine(content, room);
    files.push({ path, content: cut, complete: false });
    left -= frame(path, cut, false).length;
  }
  return { ...out, files };
}

/**
 * Adds files the verifier asked for to what it was shown. They get the reviewer's fit rules within `budgetChars`;
 * a file that does not fit is named as omitted, as the reviewer's own omissions are.
 */
export function appendFiles(ctx: ReviewContext, added: readonly Pending[], budgetChars: number): ReviewContext {
  const fitted = fitFiles(added, budgetChars, emptyContext(ctx.path));
  return { ...ctx, files: [...ctx.files, ...fitted.files], omitted: [...ctx.omitted, ...fitted.omitted] };
}

function truncateAtLine(text: string, max: number): string {
  const body = text.slice(0, Math.max(0, max - TRUNCATION_MARK.length));
  const lastBreak = body.lastIndexOf("\n");
  return (lastBreak > body.length / 2 ? body.slice(0, lastBreak) : body) + TRUNCATION_MARK;
}

function frame(path: string, content: string, complete: boolean): string {
  const state = complete ? "complete" : "truncated";
  return `=== FILE ${path} (${state}) ===\n${content}\n=== END FILE ${path} ===`;
}

/** Text for the user prompt; empty when there is nothing to show. */
export function renderContext(ctx: ReviewContext): string {
  const notes = renderNotes(ctx);
  if (ctx.files.length === 0 && notes.length === 0) return "";
  return [HEADER, ...ctx.files.map((f) => frame(f.path, f.content, f.complete)), ...notes].join("\n\n");
}

function renderNotes(ctx: ReviewContext): string[] {
  const groups: Array<[string, readonly string[]]> = [
    [`Unresolved relative imports of ${ctx.path} (no file exists at the PR head)`, ctx.unresolved],
    [`Not fetched at the PR head for ${ctx.path} (unknown, not known to be missing)`, ctx.unavailable],
    ["Named but not sent (dataPolicy.redactPaths)", ctx.redacted],
    ["Not shown (context size budget)", ctx.omitted],
  ];
  return groups.filter(([, items]) => items.length > 0).map(([title, items]) => noteLine(title, items));
}

export function noteLine(title: string, items: readonly string[]): string {
  const all = distinct([...items]);
  const shown = all.slice(0, MAX_NOTE_ITEMS).map((item) => truncate(item, MAX_NOTE_ITEM_CHARS));
  const more = all.length - shown.length;
  return `${title}: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

/** Counts for the audit trail: what the model was shown and what was withheld. */
export function contextStats(ctx: ReviewContext): { files: number; unresolved: number; unavailable: number; redacted: number; omitted: number } {
  return {
    files: ctx.files.length,
    unresolved: ctx.unresolved.length,
    unavailable: ctx.unavailable.length,
    redacted: ctx.redacted.length,
    omitted: ctx.omitted.length,
  };
}
