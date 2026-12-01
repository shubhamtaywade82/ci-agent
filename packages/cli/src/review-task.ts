/**
 * The review task: the review kind and gate, the review itself, and the must-fix issue filing. Split out of
 * run.ts so each file keeps one job. Every trigger reaches the same gate; nothing here bypasses it.
 */

import type { AuditStore, CiProvider, LlmPort, PullRequestRef, RepoHost, AgentManifest, GateConfig } from "@nemesis-oss/ci-agent-core";
import {
  evaluateReviewGate,
  MARKER,
  openFindingIssues,
  parseLedger,
  parseReviewRequest,
  runReview,
  waitForChecks,
} from "@nemesis-oss/ci-agent-core";

export interface ReviewTaskOutcome {
  readonly exitCode: 0 | 2;
  readonly mode: "review";
  readonly outcome: string;
  readonly reason?: string;
}

export interface ReviewTaskInput {
  readonly pr: PullRequestRef;
  readonly repository: string;
  readonly env: NodeJS.ProcessEnv;
  readonly manifest: AgentManifest;
  readonly host: RepoHost;
  readonly llm: LlmPort;
  readonly audit: AuditStore;
  readonly say: (line: string) => void;
}

export async function runReviewTask(input: ReviewTaskInput): Promise<ReviewTaskOutcome> {
  const { pr, host, llm, audit, manifest, say, env: runEnv } = input;
  const event = { repository: input.repository };
  // The review kind is chosen by the workflow; an unknown kind is a configuration error, never a default.
  const request = parseReviewRequest(runEnv.REVIEW_KIND, runEnv.REVIEW_INSTRUCTION);
  if (typeof request === "string") {
    say(`::error::${request}`);
    return { exitCode: 2, mode: "review", outcome: "config-error", reason: request };
  }

  // The gate runs before any model call, for every trigger alike. Automatic and manual requests get no bypass.
  const gate = manifest.modes.review.gate;
  const config: GateConfig = {
    selfChecks: gate.selfChecks,
    skipLabel: gate.skipLabel,
    ...(gate.maxChangedLines !== undefined ? { maxChangedLines: gate.maxChangedLines } : {}),
    waitMs: gate.waitSeconds * 1000,
    pollMs: 20_000,
  };
  const checks = await waitForChecks(pr.headSha, config, { readChecks: (sha) => host.listCheckRuns(sha) });
  const ledger = await host.findMarkerComment(pr.number, MARKER);
  const decision = evaluateReviewGate({
    kind: request.kind,
    repo: event.repository,
    pr,
    checks,
    reviewedHeads: ledger ? parseLedger(ledger.body).heads : [],
    config,
  });
  if (!decision.run) {
    for (const reason of decision.reasons) say(`::notice::skip (${reason.code}): ${reason.detail}`);
    return {
      exitCode: 0,
      mode: "review",
      outcome: "skipped",
      reason: decision.reasons.map((r) => r.code).join(", "),
    };
  }

  const r = await runReview(pr, { host, llm, audit, manifest }, { kind: request.kind, instruction: request.instruction });
  say(`review: posted=${r.posted} findings=${r.findings} skipped=${r.skipped} kind=${request.kind}`);

  // Must-fix findings become issues, so the reported-issue repair can pick them up. A failure here is logged and
  // never fails the review, which is already posted.
  const filing = manifest.modes.review.findingIssues;
  if (filing.enabled && r.reported.length > 0) {
    try {
      const filed = await openFindingIssues(host, {
        findings: r.reported,
        prNumber: pr.number,
        prTitle: pr.title,
        headSha: pr.headSha,
        kind: request.kind,
        label: filing.label,
        cap: filing.cap,
      });
      say(`findings: issues created=${filed.created} skipped=${filed.skipped}`);
    } catch (err) {
      say(`::notice::could not file finding issues: ${String(err).slice(0, 200)}`);
    }
  }
  return { exitCode: 0, mode: "review", outcome: r.posted ? "reviewed" : "no-findings" };
}
