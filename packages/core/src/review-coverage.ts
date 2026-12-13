/**
 * Review coverage: which chunks of the current diff a review kind has already covered.
 *
 * Coverage is keyed by chunk content hash, not by head SHA, so a run interrupted by its budget
 * resumes where it stopped and a later push re-reviews only the chunks whose content changed.
 * A head is recorded as reviewed only when every reviewable chunk is covered; a partial run
 * therefore never blocks the run that finishes the job.
 */

import type { ReviewChunk } from "./review-chunks.js";

export type CoverageStatus = "complete" | "partial";

/** What happened to this run's candidate findings. Only `confirmed` candidates are posted. */
export interface VerificationTally {
  confirmed: number;
  refuted: number;
  /** No decidable verdict: schema rejection, unsupported evidence, or an `unverifiable` verdict. */
  unverifiable: number;
  /** Dropped unverified because the run's verification budget was spent. */
  notVerified: number;
}

export function emptyTally(): VerificationTally {
  return { confirmed: 0, refuted: 0, unverifiable: 0, notVerified: 0 };
}

export function addTally(a: VerificationTally, b: VerificationTally): VerificationTally {
  return {
    confirmed: a.confirmed + b.confirmed,
    refuted: a.refuted + b.refuted,
    unverifiable: a.unverifiable + b.unverifiable,
    notVerified: a.notVerified + b.notVerified,
  };
}

export interface CoverageReport {
  status: CoverageStatus;
  /** Reviewable chunks in the current diff. */
  total: number;
  /** Chunks covered so far for this kind, prior runs included. */
  covered: number;
  /** Chunks reviewed by this run. */
  reviewedThisRun: number;
  /** Labels of chunks not attempted yet (over this run's batch budget). */
  pending: string[];
  /** Labels of chunks whose model output failed or was rejected this run; retried next run. */
  failed: string[];
  /** Files deliberately not reviewed, with reasons. */
  excluded: string[];
  /** Verification outcomes for this run's candidate findings. */
  verification?: VerificationTally;
}

/** kind -> covered chunk ids. */
export type CoverageLedger = Map<string, Set<string>>;

const KIND_RE = /^[a-z-]+$/;
const ID_RE = /^[0-9a-f]{12}$/;

/** Parse `coverage: correctness=id1.id2;security=id3` from a marker comment body. */
export function parseCoverage(body: string): CoverageLedger {
  const ledger: CoverageLedger = new Map();
  const line = body.split("\n").find((l) => l.startsWith("coverage:"));
  if (!line) return ledger;
  for (const entry of line.slice("coverage:".length).trim().split(";")) {
    const [kind, ids] = entry.split("=");
    if (!kind || !KIND_RE.test(kind) || ids === undefined) continue;
    ledger.set(kind, new Set(ids.split(".").filter((id) => ID_RE.test(id))));
  }
  return ledger;
}

export function serializeCoverage(ledger: CoverageLedger): string {
  return [...ledger.entries()]
    .filter(([, ids]) => ids.size > 0)
    .map(([kind, ids]) => `${kind}=${[...ids].join(".")}`)
    .join(";");
}

/** Chunks not yet covered for this kind, split into this run's batch and what remains pending. */
export function planBatch(
  chunks: readonly ReviewChunk[],
  covered: ReadonlySet<string>,
  maxChunks: number,
): { batch: ReviewChunk[]; pending: ReviewChunk[] } {
  const uncovered = chunks.filter((c) => !covered.has(c.id));
  return { batch: uncovered.slice(0, maxChunks), pending: uncovered.slice(maxChunks) };
}

/**
 * Next ledger state: add this run's reviewed chunks to the kind, then prune every kind to the
 * chunks of the current diff. Pruning bounds the ledger to one diff's worth of ids.
 */
export function nextCoverage(
  previous: CoverageLedger,
  kind: string,
  reviewedIds: readonly string[],
  currentIds: ReadonlySet<string>,
): CoverageLedger {
  const next: CoverageLedger = new Map();
  for (const [k, ids] of previous) next.set(k, new Set([...ids].filter((id) => currentIds.has(id))));
  const merged = next.get(kind) ?? new Set<string>();
  for (const id of reviewedIds) if (currentIds.has(id)) merged.add(id);
  next.set(kind, merged);
  return next;
}

export function buildCoverageReport(input: {
  chunks: readonly ReviewChunk[];
  covered: ReadonlySet<string>;
  reviewedThisRun: number;
  pending: readonly ReviewChunk[];
  failed: readonly ReviewChunk[];
  excluded: readonly string[];
  verification?: VerificationTally;
}): CoverageReport {
  const covered = input.chunks.filter((c) => input.covered.has(c.id)).length;
  return {
    status: covered === input.chunks.length ? "complete" : "partial",
    total: input.chunks.length,
    covered,
    reviewedThisRun: input.reviewedThisRun,
    pending: input.pending.map((c) => c.label),
    failed: input.failed.map((c) => c.label),
    excluded: [...input.excluded],
    verification: input.verification ?? emptyTally(),
  };
}
