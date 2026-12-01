/**
 * The review gate: deterministic preconditions checked before any model call, because AI reviews cost
 * money. Automatic, manual and comment-triggered requests all pass through it, with no bypass. It collects
 * every failing reason, so a skip explains itself.
 *
 * Ported from the kit's ci-agent (tools/ci-agent/src/review/gate.ts and gate-state.ts). The decision is
 * pure; `waitForChecks` takes its clock and reader as parameters so tests never sleep.
 */

import type { CheckRunSummary, PullRequestRef, ReviewedHead } from "./types.js";
import type { ReviewKind } from "./review-request.js";

export type GateCode =
  | "closed"
  | "draft"
  | "fork"
  | "skip-label"
  | "no-checks"
  | "checks-pending"
  | "checks-failing"
  | "already-reviewed"
  | "over-budget";

export interface GateReason {
  readonly code: GateCode;
  readonly detail: string;
}

export interface GateConfig {
  /** The review's own check names, excluded from "all other checks". Case-insensitive. */
  readonly selfChecks: ReadonlyArray<string>;
  readonly skipLabel: string;
  /** Unset means no size limit on additions plus deletions. */
  readonly maxChangedLines?: number;
  /** How long to wait for other checks to finish, in milliseconds (0 disables the wait). */
  readonly waitMs: number;
  readonly pollMs: number;
}

export interface GateInput {
  readonly kind: ReviewKind;
  readonly repo: string;
  readonly pr: Pick<PullRequestRef, "state" | "draft" | "headSha" | "headRepoFullName" | "labels" | "changedLines">;
  readonly checks: ReadonlyArray<CheckRunSummary>;
  readonly reviewedHeads: ReadonlyArray<ReviewedHead>;
  readonly config: GateConfig;
}

export interface GateDecision {
  readonly run: boolean;
  readonly reasons: ReadonlyArray<GateReason>;
}

// A skipped or neutral check did not fail; anything else that is not success did.
const PASSING = new Set(["success", "skipped", "neutral"]);

export function otherChecks(checks: ReadonlyArray<CheckRunSummary>, selfChecks: ReadonlyArray<string>): CheckRunSummary[] {
  const self = new Set(selfChecks.map((n) => n.toLowerCase()));
  return checks.filter((c) => !self.has(c.name.toLowerCase()));
}

function prReasons(input: GateInput): GateReason[] {
  const { pr, config } = input;
  const reasons: GateReason[] = [];
  if (pr.state !== "open") reasons.push({ code: "closed", detail: `the PR is ${pr.state}` });
  if (pr.draft) reasons.push({ code: "draft", detail: "the PR is a draft" });
  if (pr.headRepoFullName !== input.repo) {
    reasons.push({ code: "fork", detail: `the head is from ${pr.headRepoFullName || "an unknown repository"}` });
  }
  if (pr.labels.includes(config.skipLabel)) {
    reasons.push({ code: "skip-label", detail: `the PR has the ${config.skipLabel} label` });
  }
  if (config.maxChangedLines !== undefined && (pr.changedLines ?? 0) > config.maxChangedLines) {
    reasons.push({
      code: "over-budget",
      detail: `${pr.changedLines} changed lines exceed the ${config.maxChangedLines}-line budget`,
    });
  }
  return reasons;
}

function checkReasons(input: GateInput): GateReason[] {
  const others = otherChecks(input.checks, input.config.selfChecks);
  if (others.length === 0) return [{ code: "no-checks", detail: "no other checks have run on the head commit yet" }];
  const pending = others.filter((c) => c.status !== "completed").map((c) => c.name);
  const failing = others
    .filter((c) => c.status === "completed" && !PASSING.has(c.conclusion ?? ""))
    .map((c) => `${c.name} (${c.conclusion ?? "no conclusion"})`);
  const reasons: GateReason[] = [];
  if (pending.length > 0) reasons.push({ code: "checks-pending", detail: `still running: ${pending.join(", ")}` });
  if (failing.length > 0) reasons.push({ code: "checks-failing", detail: `not green: ${failing.join(", ")}` });
  return reasons;
}

export function evaluateReviewGate(input: GateInput): GateDecision {
  const reasons = [...prReasons(input), ...checkReasons(input)];
  if (input.reviewedHeads.some((r) => r.kind === input.kind && r.sha === input.pr.headSha)) {
    reasons.push({
      code: "already-reviewed",
      detail: `a ${input.kind} review already exists for ${input.pr.headSha.slice(0, 7)}`,
    });
  }
  return { run: reasons.length === 0, reasons };
}

export interface WaitDeps {
  readonly readChecks: (sha: string) => Promise<CheckRunSummary[]>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Re-reads the head's checks until no other check is still running, or `waitMs` is spent. A slow external
 * check then does not make an automatic review skip forever; a check that is still pending at the deadline
 * is reported by the gate as pending, so the review is skipped and says why.
 */
export async function waitForChecks(sha: string, config: GateConfig, deps: WaitDeps): Promise<CheckRunSummary[]> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + config.waitMs;
  let checks = await deps.readChecks(sha);
  while (otherChecks(checks, config.selfChecks).some((c) => c.status !== "completed") && now() < deadline) {
    await sleep(config.pollMs);
    checks = await deps.readChecks(sha);
  }
  return checks;
}
