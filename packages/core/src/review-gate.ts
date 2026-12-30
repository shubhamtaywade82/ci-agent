/**
 * Deterministic review gate (parity matrix row 1).
 *
 * Preconditions checked BEFORE consulting the LLM so skips are cheap,
 * deterministic, and self-explaining. No bypass path exists for PR runs.
 */

import type { CheckRunRef, PullRequestRef, RepoHost } from "./types.js";
import type { ReviewKind } from "./review-request.js";
import { MARKER } from "./review-body.js";
import { parseCoverage, serializeCoverage, type CoverageLedger } from "./review-coverage.js";

export type ReviewGateCode =
  | "source-not-permitted"
  | "closed"
  | "draft"
  | "fork"
  | "skip-label"
  | "no-checks"
  | "checks-pending"
  | "checks-failing"
  | "already-reviewed"
  | "llm-unavailable";

export interface ReviewGateReason {
  readonly code: ReviewGateCode;
  readonly detail: string;
}

export interface ReviewGateInput {
  readonly kind: ReviewKind;
  readonly repo: string;
  readonly pr: PullRequestRef;
  readonly labels: readonly string[];
  readonly skipLabel: string;
  readonly checks: readonly CheckRunRef[];
  readonly selfChecks: readonly string[];
  readonly requireGreenChecks: boolean;
  readonly reviewedHeads: ReadonlyArray<{ readonly kind: string; readonly sha: string }>;
  /** dataPolicy.sendSourceToCloud. Review transmits the diff to the model, so it is a gate, not a default. */
  readonly sendSourceToCloud: boolean;
}

export interface ReviewGateDecision {
  readonly run: boolean;
  readonly reasons: readonly ReviewGateReason[];
}

const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

export function excludeSelfChecks(
  checks: readonly CheckRunRef[],
  selfChecks: readonly string[],
): CheckRunRef[] {
  const self = new Set(selfChecks.map((s) => s.toLowerCase()));
  return checks.filter((c) => !self.has(c.name.toLowerCase()));
}

/**
 * Evaluate all deterministic preconditions for a PR review.
 * Collects every failing condition so the caller/audit log surfaces all reasons at once.
 */
export function evaluateReviewGate(input: ReviewGateInput): ReviewGateDecision {
  const reasons: ReviewGateReason[] = [];
  const { pr } = input;

  if (!input.sendSourceToCloud) {
    reasons.push({ code: "source-not-permitted", detail: "dataPolicy.sendSourceToCloud is false; repository-owner approval is required" });
  }
  if (pr.state !== "open") reasons.push({ code: "closed", detail: `PR #${pr.number} is ${pr.state}` });
  if (pr.draft) reasons.push({ code: "draft", detail: `PR #${pr.number} is a draft` });
  if (pr.headRepoFullName !== input.repo) {
    reasons.push({ code: "fork", detail: `PR head repo ${pr.headRepoFullName} is external to ${input.repo}` });
  }
  if (input.skipLabel && input.labels.includes(input.skipLabel)) {
    reasons.push({ code: "skip-label", detail: `PR carries skip label "${input.skipLabel}"` });
  }

  if (input.requireGreenChecks) {
    const others = excludeSelfChecks(input.checks, input.selfChecks);
    if (others.length === 0) {
      reasons.push({ code: "no-checks", detail: "no other CI checks reported for head commit yet" });
    } else {
      const pending = others.filter((c) => c.status !== "completed").map((c) => c.name);
      const failing = others
        .filter((c) => c.status === "completed" && !PASSING_CONCLUSIONS.has(c.conclusion ?? ""))
        .map((c) => `${c.name} (${c.conclusion ?? "none"})`);
      if (pending.length > 0) reasons.push({ code: "checks-pending", detail: `checks still running: ${pending.join(", ")}` });
      if (failing.length > 0) reasons.push({ code: "checks-failing", detail: `checks not green: ${failing.join(", ")}` });
    }
  }

  if (input.reviewedHeads.some((r) => r.kind === input.kind && r.sha === pr.headSha)) {
    reasons.push({
      code: "already-reviewed",
      detail: `${input.kind} review already recorded for head ${pr.headSha.slice(0, 7)}`,
    });
  }

  return { run: reasons.length === 0, reasons };
}

const HEAD_ENTRY_RE = /^([a-z-]+)@([0-9a-f]{7,40})$/i;

/** Parse `reviewed-heads: correctness@abc1234,security@abc1234` from a marker comment body. */
export function parseReviewedHeads(body: string): Array<{ kind: string; sha: string }> {
  const line = body.split("\n").find((l) => l.startsWith("reviewed-heads:"));
  if (!line) return [];
  const raw = line.slice("reviewed-heads:".length).trim();
  if (!raw) return [];
  const out: Array<{ kind: string; sha: string }> = [];
  for (const part of raw.split(",")) {
    const entry = HEAD_ENTRY_RE.exec(part.trim());
    if (entry?.[1] && entry[2]) out.push({ kind: entry[1], sha: entry[2] });
  }
  return out;
}

/** Serialize the existing head records unchanged (a partial run records nothing new). */
export function keepReviewedHeads(existing: ReadonlyArray<{ kind: string; sha: string }>): string {
  return existing.map((e) => `${e.kind}@${e.sha}`).join(",");
}

/** Merge a new `(kind, sha)` review record with previous entries, bounded to the latest 10. */
export function recordReviewedHead(
  existing: ReadonlyArray<{ kind: string; sha: string }>,
  kind: ReviewKind,
  sha: string,
): string {
  const deduped = existing.filter((e) => !(e.kind === kind && e.sha === sha));
  return [...deduped, { kind, sha }].slice(-10).map((e) => `${e.kind}@${e.sha}`).join(",");
}

export interface LedgerComment {
  body: string;
  fingerprints: Set<string>;
  lastRunAt: string | null;
  reviewedHeads: Array<{ kind: string; sha: string }>;
  coverage: CoverageLedger;
}

export async function loadLedger(host: RepoHost, pr: PullRequestRef): Promise<LedgerComment> {
  const marker = await host.findMarkerComment(pr.number, MARKER);
  if (!marker) return { body: "", fingerprints: new Set(), lastRunAt: null, reviewedHeads: [], coverage: new Map() };
  return parseLedger(marker.body);
}

export function parseLedger(body: string): LedgerComment {
  const fingerprints = new Set<string>();
  let lastRunAt: string | null = null;
  const fpMatch = /fingerprints:\s*([0-9a-f,-]*)/.exec(body);
  const atMatch = /last-run:\s*(\S+)/.exec(body);
  if (fpMatch?.[1]) {
    for (const fp of fpMatch[1].split(",")) {
      if (fp.trim().length > 0) fingerprints.add(fp.trim());
    }
  }
  if (atMatch?.[1]) lastRunAt = atMatch[1];
  return { body, fingerprints, lastRunAt, reviewedHeads: parseReviewedHeads(body), coverage: parseCoverage(body) };
}

export async function updateLedgerComment(
  host: RepoHost,
  pr: PullRequestRef,
  update: { lastRunAt: string; fingerprints: string[]; reviewedHeads: string; coverage: CoverageLedger; summary: string },
): Promise<void> {
  const existing = await host.findMarkerComment(pr.number, MARKER);
  // The machine-readable fields stay in the body so the ledger survives, but the
  // HTML comment keeps them out of the rendered conversation. The marker comment
  // itself is the dedupe ledger, not the review; minimize it when the host can.
  const body = [
    update.summary,
    "",
    "<!--",
    `last-run: ${update.lastRunAt}`,
    `fingerprints: ${update.fingerprints.join(",")}`,
    `reviewed-heads: ${update.reviewedHeads}`,
    `coverage: ${serializeCoverage(update.coverage)}`,
    "-->",
    MARKER,
  ].join("\n");
  let commentId: number;
  if (existing) {
    await host.updateComment(pr.number, existing.id, body);
    commentId = existing.id;
  } else {
    commentId = await host.createComment(pr.number, body);
  }
  if (host.minimizeComment) {
    await host.minimizeComment(commentId).catch(() => undefined);
  }
}
