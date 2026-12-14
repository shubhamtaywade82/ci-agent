/**
 * Coverage-preserving diff partitioner for the review pipeline.
 *
 * Every reviewable change lands in some chunk: files are split by hunk, and a hunk larger than the
 * budget is split by line range. Nothing is truncated away. Files the agent deliberately does not
 * review (lockfiles, binaries, generated output) are reported as excluded, with a reason, so they
 * can never be confused with changes that were dropped.
 */

import { sha256 } from "./fingerprint.js";
import { parseUnifiedDiff, type DiffFile, type DiffHunk } from "./diff.js";
import { matchesAny, patternToRegex } from "./glob.js";
import { DEFAULT_REVIEW_KIND, type ReviewKind } from "./review-request.js";
import { rankFiles } from "./review-select.js";

/** Paths the agent will not review — lockfiles, binaries, vendored code. */
const NON_REVIEWABLE = [
  "**/*.lock",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "**/bun.lockb",
  "**/go.sum",
  "**/Cargo.lock",
  "**/*.min.js",
  "**/*.map",
  "**/dist/**",
  "**/node_modules/**",
  "**/vendor/**",
  "**/*.svg",
  "**/*.png",
  "**/*.jpg",
  "**/*.jpeg",
  "**/*.gif",
  "**/*.webp",
  "**/*.ico",
  "**/*.woff",
  "**/*.woff2",
  "**/*.ttf",
];

export const DEFAULT_TOKENS_PER_CHUNK = 5_000;
const CHARS_PER_TOKEN = 4;
// Room for the " (hunk part k/n)" suffix added when a hunk is split.
const PART_SUFFIX_RESERVE = 32;
const LINE_TRUNCATION_NOTE = " …[line truncated: longer than the chunk budget]";

export interface ReviewChunk {
  /** Content hash: the same rendered change always has the same id, across runs and pushes. */
  id: string;
  path: string;
  /** Human-readable location for coverage reports, e.g. `src/a.ts (part 2/3, new lines 120-188)`. */
  label: string;
  content: string;
}

export interface Partition {
  chunks: ReviewChunk[];
  /** Files deliberately not reviewed, each with its reason. */
  excluded: string[];
}

interface Segment {
  text: string;
  first?: number;
  last?: number;
}

export function filterReviewableFiles(paths: string[]): string[] {
  return paths.filter((p) => !NON_REVIEWABLE.some((pat) => patternToRegex(pat).test(p)));
}

/** Why a changed file is not sent for review, or undefined when it is. */
function exclusionReason(file: DiffFile, reviewable: ReadonlySet<string>, redactPaths: readonly string[]): string | undefined {
  if (!reviewable.has(file.path)) return "excluded by path rule";
  if (matchesAny(file.path, redactPaths)) return "redacted by dataPolicy.redactPaths";
  if (file.isBinary) return "binary";
  return file.hunks.length === 0 ? "no textual changes" : undefined;
}

/**
 * Partition a PR diff into bounded chunks that together cover every reviewable change. Files matching
 * `redactPaths` are excluded: their diff is model input like any other, so the data policy applies here too.
 */
export function partitionDiff(
  diff: string,
  tokensPerChunk = DEFAULT_TOKENS_PER_CHUNK,
  kind: ReviewKind = DEFAULT_REVIEW_KIND,
  redactPaths: readonly string[] = [],
): Partition {
  const parsed = parseUnifiedDiff(diff);
  const reviewable = new Set(filterReviewableFiles(parsed.files.map((f) => f.path)));
  const excluded: string[] = [];
  const files: DiffFile[] = [];
  for (const file of parsed.files) {
    const reason = exclusionReason(file, reviewable, redactPaths);
    if (reason !== undefined) excluded.push(`${file.path} (${reason})`);
    else files.push(file);
  }
  const maxChars = tokensPerChunk * CHARS_PER_TOKEN;
  const chunks = rankFiles(files, kind).flatMap((file) => partitionFile(file, maxChars));
  return { chunks, excluded };
}

function partitionFile(file: DiffFile, maxChars: number): ReviewChunk[] {
  const header = `diff of ${file.path}${file.oldPath && file.oldPath !== file.path ? ` (renamed from ${file.oldPath})` : ""}\n`;
  const budget = Math.max(maxChars - header.length, 1);
  const groups = packSegments(file.hunks.flatMap((h) => splitHunk(h, budget)), budget);
  return groups.map((group, i) => {
    const content = header + group.map((s) => s.text).join("\n");
    const label = groups.length === 1 ? file.path : `${file.path} (part ${i + 1}/${groups.length}${lineRange(group)})`;
    return { id: sha256(`${file.path}\n${content}`).slice(0, 12), path: file.path, label, content };
  });
}

/** Greedily pack consecutive segments into groups that fit the budget; a group never spans files. */
function packSegments(segments: Segment[], budget: number): Segment[][] {
  const groups: Segment[][] = [];
  let current: Segment[] = [];
  let used = 0;
  for (const seg of segments) {
    const cost = seg.text.length + 1;
    if (current.length > 0 && used + cost > budget) {
      groups.push(current);
      current = [];
      used = 0;
    }
    current.push(seg);
    used += cost;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Render a hunk and, when it exceeds the budget, split it by line range under repeated headers. */
function splitHunk(h: DiffHunk, budget: number): Segment[] {
  const header = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
  const rows = renderRows(h, budget - header.length - PART_SUFFIX_RESERVE);
  const whole = rows.reduce((n, r) => n + r.text.length + 1, header.length);
  if (whole <= budget) return [toSegment(header, rows)];

  const parts: Array<typeof rows> = [];
  let current: typeof rows = [];
  let used = header.length + PART_SUFFIX_RESERVE;
  for (const row of rows) {
    if (current.length > 0 && used + row.text.length + 1 > budget) {
      parts.push(current);
      current = [];
      used = header.length + PART_SUFFIX_RESERVE;
    }
    current.push(row);
    used += row.text.length + 1;
  }
  if (current.length > 0) parts.push(current);
  return parts.map((part, i) => toSegment(`${header} (hunk part ${i + 1}/${parts.length})`, part));
}

function toSegment(header: string, rows: Array<{ text: string; line?: number }>): Segment {
  const lines = rows.map((r) => r.line).filter((n): n is number => n !== undefined);
  return {
    text: `${header}\n${rows.map((r) => r.text).join("\n")}`,
    ...(lines.length > 0 ? { first: lines[0], last: lines[lines.length - 1] } : {}),
  };
}

/**
 * One row per diff line, with the absolute new-file line number in a left margin:
 * `<diff marker> <line number|----> | <content>`. The model never counts from the hunk header.
 */
function renderRows(h: DiffHunk, maxRow: number): Array<{ text: string; line?: number }> {
  let newLine = h.newStart;
  return h.lines.map((raw) => {
    const marker = raw[0] ?? " ";
    const body = raw.slice(1);
    const numbered = marker === "+" || marker === " ";
    const text = clipRow(numbered ? `${marker} ${String(newLine).padStart(4, " ")} | ${body}` : `${marker} ---- | ${body}`, maxRow);
    if (!numbered) return { text };
    return { text, line: newLine++ };
  });
}

/** A single line longer than a whole chunk (minified code) is the only content ever cut. */
function clipRow(text: string, maxRow: number): string {
  const limit = Math.max(maxRow, 80);
  return text.length <= limit ? text : text.slice(0, limit - LINE_TRUNCATION_NOTE.length) + LINE_TRUNCATION_NOTE;
}

function lineRange(group: Segment[]): string {
  const firsts = group.map((s) => s.first).filter((n): n is number => n !== undefined);
  const lasts = group.map((s) => s.last).filter((n): n is number => n !== undefined);
  if (firsts.length === 0) return "";
  return `, new lines ${Math.min(...firsts)}-${Math.max(...lasts)}`;
}
