/**
 * Review orchestrator: PR diff → chunked review → verified findings → one COMMENT review and the
 * marker-comment dedupe ledger.
 *
 * Invariants enforced here:
 *   - PR content is data only; it is never executed.
 *   - Only findings anchored to the right side of the diff are posted
 *     (GitHub rejects out-of-diff positions; the filter lives in code,
 *     not in the prompt).
 *   - A finding is posted only when a second call confirms it and every quote it cites appears
 *     verbatim in the code (review-verify.ts).
 *   - The review event is always COMMENT — never APPROVE/REQUEST_CHANGES.
 *   - Duplicate findings are deduped against the marker comment ledger.
 *   - Every reviewable change is partitioned into some chunk; nothing is
 *     silently truncated or dropped (review-chunks.ts). Files matching
 *     dataPolicy.redactPaths are excluded and named as excluded.
 *   - A chunk that fails at any step contributes nothing, is audited, and
 *     stays uncovered so the next run retries it. If every chunk of a run
 *     fails, the run aborts (fail-closed) and posts nothing.
 *   - A head is recorded as reviewed only when every chunk is covered; the
 *     review states COMPLETE or PARTIAL coverage (review-coverage.ts).
 */

import { buildAnchorLines } from "./diff.js";
import { findingFingerprint, truncate } from "./fingerprint.js";
import { classifyLlmUnavailable } from "./llm-errors.js";
import { auditAppend, reviewBatch, type ReviewDeps, type RunContext } from "./review-batch.js";
import { MARKER, renderInlineComment, renderReviewBody, withCoverage } from "./review-body.js";
import { partitionDiff } from "./review-chunks.js";
import { buildCoverageReport, nextCoverage, planBatch, type CoverageReport } from "./review-coverage.js";
import { ContextCache } from "./review-context.js";
import {
  evaluateReviewGate,
  keepReviewedHeads,
  loadLedger,
  parseLedger,
  recordReviewedHead,
  updateLedgerComment,
  type LedgerComment,
  type ReviewGateDecision,
  type ReviewGateReason,
} from "./review-gate.js";
import { DEFAULT_REVIEW_KIND, type ReviewRequest } from "./review-request.js";
import { MAX_VERIFICATIONS_PER_RUN } from "./review-verify.js";
import type { PullRequestRef, ReviewFinding } from "./types.js";

export { MARKER, parseLedger };
export { PROMPT_VERSION } from "./review-prompt.js";
export { filterReviewableFiles, partitionDiff, type ReviewChunk } from "./review-chunks.js";
export type { ReviewDeps } from "./review-batch.js";

/** Allowed (path, line) positions for inline comments: added lines on the new side. */
export function buildAnchors(diff: string): Map<string, Set<number>> {
  const anchors = new Map<string, Set<number>>();
  for (const [path, lines] of buildAnchorLines(diff)) anchors.set(path, new Set(lines.keys()));
  return anchors;
}

export interface ReviewOutcome {
  posted: boolean;
  findings: number;
  /** Excluded files plus chunks left pending or failed. */
  skipped: number;
  coverage?: CoverageReport;
  skipReasons?: readonly ReviewGateReason[];
}

export async function runReview(pr: PullRequestRef, deps: ReviewDeps): Promise<ReviewOutcome> {
  const { host, audit, manifest } = deps;
  const request: ReviewRequest = deps.reviewRequest ?? { kind: DEFAULT_REVIEW_KIND };
  const ctx: RunContext = {
    pr,
    deps,
    request,
    repo: `${pr.headRepoFullName}`,
    task: `review#${pr.number}`,
    files: new ContextCache(host, pr.headSha),
    verifyLeft: MAX_VERIFICATIONS_PER_RUN,
  };

  if (!manifest.modes.review.enabled) {
    await auditAppend(audit, ctx.repo, "review", ctx.task, "task-skip", { outcome: "skipped", detail: { reason: "review disabled" } });
    return { posted: false, findings: 0, skipped: 0 };
  }

  const ledger = await loadLedger(host, pr);
  const gate = await evaluateGate(ctx, ledger);
  if (!gate.run) {
    await auditAppend(audit, ctx.repo, "review", ctx.task, "task-skip", {
      outcome: "skipped",
      detail: { kind: request.kind, reasons: gate.reasons },
    });
    return { posted: false, findings: 0, skipped: 0, skipReasons: gate.reasons };
  }

  const diff = await host.getDiff(pr.number);
  const { chunks, excluded } = partitionDiff(diff, undefined, request.kind, manifest.dataPolicy.redactPaths);
  const currentIds = new Set(chunks.map((c) => c.id));
  const priorCovered = new Set([...(ledger.coverage.get(request.kind) ?? [])].filter((id) => currentIds.has(id)));
  const { batch, pending } = planBatch(chunks, priorCovered, manifest.modes.review.maxChunks);
  let result: Awaited<ReturnType<typeof reviewBatch>>;
  try {
    result = await reviewBatch(ctx, batch, buildAnchorLines(diff));
  } catch (err) {
    const unavailable = classifyLlmUnavailable(err);
    if (!unavailable) throw err;
    // Provider auth/billing/quota is an explicit benign skip: no review, no
    // ledger change, and the next run retries the same head.
    await auditAppend(audit, ctx.repo, "review", ctx.task, "task-skip", {
      outcome: "skipped",
      detail: {
        kind: request.kind,
        reason: "llm-unavailable",
        providerErrorKind: unavailable.kind,
        ...(unavailable.status !== undefined ? { status: unavailable.status } : {}),
        error: unavailable.message,
      },
    });
    return {
      posted: false,
      findings: 0,
      skipped: 0,
      skipReasons: [{ code: "llm-unavailable", detail: `${unavailable.kind}: ${unavailable.message}` }],
    };
  }

  const reviewedIds = result.reviewed.map((c) => c.id);
  const coverage = buildCoverageReport({
    chunks,
    covered: new Set([...priorCovered, ...reviewedIds]),
    reviewedThisRun: reviewedIds.length,
    pending: [...result.unattempted, ...pending],
    failed: result.failed,
    excluded,
    verification: result.tally,
  });
  const ledgerState = {
    coverage: nextCoverage(ledger.coverage, request.kind, reviewedIds, currentIds),
    reviewedHeads: coverage.status === "complete"
      ? recordReviewedHead(ledger.reviewedHeads, request.kind, pr.headSha)
      : keepReviewedHeads(ledger.reviewedHeads),
  };
  return publish(ctx, ledger, ledgerState, result.findings, coverage);
}

async function evaluateGate(ctx: RunContext, ledger: LedgerComment): Promise<ReviewGateDecision> {
  const { host, manifest } = ctx.deps;
  const cfg = manifest.modes.review;
  const labels = host.getLabels ? await host.getLabels(ctx.pr.number) : [];
  const checks = cfg.requireGreenChecks && host.getCheckRunsForRef ? await host.getCheckRunsForRef(ctx.pr.headSha) : [];
  return evaluateReviewGate({
    kind: ctx.request.kind,
    repo: ctx.repo,
    pr: ctx.pr,
    labels,
    skipLabel: cfg.skipLabel,
    checks,
    selfChecks: cfg.selfChecks,
    requireGreenChecks: cfg.requireGreenChecks && Boolean(host.getCheckRunsForRef),
    reviewedHeads: ledger.reviewedHeads,
    sendSourceToCloud: manifest.dataPolicy.sendSourceToCloud,
  });
}

const fingerprintOf = (f: ReviewFinding): string =>
  findingFingerprint({ source: "llm-review", severity: f.severity, path: f.path, message: f.message });

/** Post fresh findings (if any) and always rewrite the ledger with the new coverage state. */
async function publish(
  ctx: RunContext,
  ledger: LedgerComment,
  state: { coverage: ReturnType<typeof nextCoverage>; reviewedHeads: string },
  findings: ReviewFinding[],
  coverage: CoverageReport,
): Promise<ReviewOutcome> {
  const { host, audit } = ctx.deps;
  const kind = ctx.request.kind;
  const skipped = coverage.excluded.length + coverage.pending.length + coverage.failed.length;
  const fresh = findings.filter((f) => !ledger.fingerprints.has(fingerprintOf(f)));
  const writeLedger = (summary: string, fingerprints: string[]) =>
    updateLedgerComment(host, ctx.pr, { lastRunAt: new Date().toISOString(), fingerprints, ...state, summary: withCoverage(summary, coverage) });
  const detail = { chunks: coverage.reviewedThisRun, coverage: coverage.status, covered: coverage.covered, total: coverage.total, kind };

  if (fresh.length === 0) {
    await auditAppend(audit, ctx.repo, "review", ctx.task, "task-done", { outcome: "success", detail: { findings: 0, deduped: findings.length, ...detail } });
    const summary = coverage.total === 0
      ? "nemesis ci-agent: no reviewable files in this diff."
      : findings.length > 0
        ? `nemesis ci-agent: ${findings.length} finding(s) already reported (deduped; kind=${kind}).`
        : `nemesis ci-agent: 0 actionable findings (kind=${kind}).`;
    await writeLedger(summary, [...ledger.fingerprints]);
    return { posted: false, findings: 0, skipped, coverage };
  }

  const degradedReason = await postFindings(ctx, fresh, coverage);
  await auditAppend(audit, ctx.repo, "review", ctx.task, "action-applied", {
    // The audit outcome stays "success". A body-only fallback is recorded in detail.inline.
    outcome: "success",
    detail: { review: "posted", inline: degradedReason === undefined, findings: fresh.length, ...detail, ...(degradedReason !== undefined ? { reason: degradedReason } : {}) },
  });
  await writeLedger(`nemesis ci-agent: ${fresh.length} finding(s) posted (kind=${kind}).`, [...ledger.fingerprints, ...fresh.map(fingerprintOf)]);
  return { posted: true, findings: fresh.length, skipped, coverage };
}

/** Post one COMMENT review. Returns the reason when inline placement failed and the body-only fallback was used. */
async function postFindings(ctx: RunContext, fresh: ReviewFinding[], coverage: CoverageReport): Promise<string | undefined> {
  const { host } = ctx.deps;
  const comments = fresh.map((f) => ({
    path: f.path,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    side: "RIGHT" as const,
    body: renderInlineComment(f),
  }));
  try {
    await host.postReview(ctx.pr.number, { event: "COMMENT", body: renderReviewBody(fresh, coverage, { inline: true }), comments, headSha: ctx.pr.headSha });
    return undefined;
  } catch (err) {
    // GitHub returns 422 when any one comment cannot be placed on the diff. Re-post the same
    // findings as a body-only review so they are not lost; a second failure propagates (fail-closed).
    await host.postReview(ctx.pr.number, { event: "COMMENT", body: renderReviewBody(fresh, coverage, { inline: false }), comments: [], headSha: ctx.pr.headSha });
    return truncate(String(err), 200);
  }
}
