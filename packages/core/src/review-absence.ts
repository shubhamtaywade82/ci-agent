/**
 * Absence claims are checked, not trusted. A verdict that relies on a repository path being missing must
 * declare that path. The judge then asks the PR head whether any file the path may resolve to exists: one
 * that does contradicts the verdict, and a read that fails proves nothing either way.
 *
 * Limit: a declared path names a file or a module's index file. A claim that a whole directory is missing
 * is checked only through its index files, so it is weaker than a file claim.
 */

import { candidatePaths, type ContextCache } from "./review-context.js";
import { listedPaths, type AbsenceCheck, type AbsenceStatus } from "./review-verify.js";

const MAX_PATH_CHARS = 512;
const SEGMENT = /^[A-Za-z0-9_@+.-]+$/;

/** The paths a verdict declares absent. Malformed entries are skipped; the schema has already rejected them. */
export function declaredAbsence(raw: unknown): string[] {
  return listedPaths(raw, "absence");
}

/**
 * A repo-relative path made of plain segments. Rejecting `.`, `..`, empty segments and other characters keeps
 * a model-written path from addressing a different route of the repository API.
 */
export function isRepoPath(path: string): boolean {
  return path.length <= MAX_PATH_CHARS && path.split("/").every((segment) => segment !== "." && segment !== ".." && SEGMENT.test(segment));
}

/** `missing` only when every file the path may resolve to is missing at the ref. */
export async function absenceStatus(cache: ContextCache, path: string): Promise<AbsenceStatus> {
  if (!isRepoPath(path)) return "invalid";
  let status: AbsenceStatus = "missing";
  for (const candidate of candidatePaths(path)) {
    const got = await cache.fetch(candidate);
    if (got.kind === "found") return "present";
    if (got.kind === "unavailable") status = "unavailable";
  }
  return status;
}

/** Status of each path the verdict declares absent, each checked once. */
export async function absenceChecks(cache: ContextCache, raw: unknown): Promise<AbsenceCheck> {
  const checks = new Map<string, AbsenceStatus>();
  for (const path of declaredAbsence(raw)) {
    if (!checks.has(path)) checks.set(path, await absenceStatus(cache, path));
  }
  return checks;
}
