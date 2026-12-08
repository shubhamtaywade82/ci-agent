/**
 * Which changed files a capped review reads. Diff order is path order, which puts docs and config
 * ahead of code on a large PR, so files are ranked by class and change size instead.
 */
import type { DiffFile } from "./diff.js";
import type { ReviewKind } from "./review-request.js";

export type FileClass = "source" | "test" | "config" | "docs" | "generated";

const GENERATED = [/(^|\/)(dist|build|coverage)\//, /\.min\.[cm]?js$/, /\.snap$/];
// Language-agnostic: Go (_test.go), Python (test_*.py), Ruby (_spec.rb) as well as JS/TS.
const TEST = [
  /(^|\/)(test|tests|__tests__|fixtures)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /_test\.[^/.]+$/,
  /(^|\/)test_[^/]*\.[^/.]+$/,
  /_spec\.[^/.]+$/,
];
const DOCS = [/\.(md|mdx|rst|txt|adoc)$/i, /(^|\/)docs\//];
const CONFIG = [
  /(^|\/)\.[^/]+\//,
  /\.(json|ya?ml|toml|ini)$/,
  /(^|\/)\.[^/]+$/,
  /\.config\.[cm]?[jt]s$/,
  /(^|\/)Dockerfile[^/]*$/,
];

export function classifyPath(path: string): FileClass {
  if (GENERATED.some((re) => re.test(path))) return "generated";
  if (TEST.some((re) => re.test(path))) return "test";
  if (DOCS.some((re) => re.test(path))) return "docs";
  if (CONFIG.some((re) => re.test(path))) return "config";
  return "source";
}

const DEFAULT_ORDER: readonly FileClass[] = ["source", "test", "config", "docs"];
const ORDER: Partial<Record<ReviewKind, readonly FileClass[]>> = {
  testing: ["test", "source", "config", "docs"],
  documentation: ["docs", "source", "config", "test"],
  // Permissions, workflows and dependency manifests are part of the attack surface.
  security: ["source", "config", "test", "docs"],
};

// Code-point order, not localeCompare: the same on every runner, whatever its locale.
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function changedLines(file: DiffFile): number {
  return file.hunks.reduce(
    (sum, h) => sum + h.lines.filter((l) => l.startsWith("+") || l.startsWith("-")).length,
    0,
  );
}

function rank(path: string, order: readonly FileClass[]): number {
  const index = order.indexOf(classifyPath(path));
  // Generated files and any class the order omits rank after every listed class.
  return index === -1 ? order.length : index;
}

/** Files most useful for this kind of review first; ties broken by change size, then path. */
export function rankFiles(files: readonly DiffFile[], kind: ReviewKind): DiffFile[] {
  const order = ORDER[kind] ?? DEFAULT_ORDER;
  return [...files].sort(
    (a, b) =>
      rank(a.path, order) - rank(b.path, order) ||
      changedLines(b) - changedLines(a) ||
      byCodePoint(a.path, b.path),
  );
}
