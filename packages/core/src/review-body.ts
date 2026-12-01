/**
 * Rendering for the review body and the ledger summary. Pure string building, no I/O.
 * The markers are defined here so the renderer does not depend on the review orchestrator.
 *
 *  - MARKER is the ledger comment's marker (fingerprints of findings already reported).
 *  - reviewHeadMarker records one posted review per kind and head SHA, so the gate never reviews the
 *    same head twice for the same kind.
 *
 * The findings list is in the body, not only in inline comments: inline threads are easy to miss, and
 * the body is what a review notification shows.
 */

import { countsLine, renderFindingItems } from "./review-comments.js";
import { sanitizeMarkdown } from "./text.js";
import type { ReviewFinding } from "./types.js";

export const MARKER = "<!-- nemesis-ci-agent:v1 -->";

const FINDINGS_BUDGET = 40_000;
const SKIPPED_BUDGET = 10_000;

export function reviewHeadMarker(kind: string, sha: string): string {
  return `<!-- ci-agent-review kind=${kind} sha=${sha} -->`;
}

const HEAD_MARKER = /<!-- ci-agent-review kind=([a-z-]+) sha=([0-9a-f]{40}) -->/g;

/** (kind, sha) pairs of every head marker in the given bodies. */
export function parseReviewHeadMarkers(bodies: ReadonlyArray<string | null>): Array<{ kind: string; sha: string }> {
  return bodies.flatMap((b) => [...(b ?? "").matchAll(HEAD_MARKER)].map((m) => ({ kind: m[1] ?? "", sha: m[2] ?? "" })));
}

export interface ReviewBodyInput {
  readonly kind: string;
  /** Every finding reported in this review, most actionable first. */
  readonly findings: readonly ReviewFinding[];
  /** The findings that also have an inline comment on the diff. */
  readonly onDiff: ReadonlySet<ReviewFinding>;
  readonly chunks: number;
  /** Lines for the "Not reviewed" section: skipped paths and the reason. */
  readonly skipped: readonly string[];
  readonly headSha: string;
  /** The review placed no inline comments (a body-only fallback), so the note says so. */
  readonly inlineFailed?: boolean;
  /** Findings from earlier runs on this PR that this review did not repeat. */
  readonly alreadyReported?: number;
}

export function renderReviewBody(input: ReviewBodyInput): string {
  const items = fitLines(renderFindingItems(input.findings, input.onDiff), FINDINGS_BUDGET);
  const sections = [
    `## AI Review (advisory, ${input.kind})`,
    `Reviewed ${input.chunks} diff chunk(s); ${input.findings.length} new finding(s)${
      input.alreadyReported ? `, ${input.alreadyReported} already reported` : ""
    }.`,
    countsLine(input.findings),
  ];
  if (input.inlineFailed) {
    sections.push("Inline comments could not be placed on the diff, so the findings are listed here.");
  }
  if (input.findings.length > 0) sections.push(`### Findings\n\n${items.join("\n\n")}`);
  const coverage = renderCoverage(input.skipped);
  if (coverage !== "") sections.push(coverage);
  sections.push(
    "Deterministic checks (typecheck/lint/tests) remain authoritative; this review is advisory only.",
    "---\n_Advisory AI review (Ollama Cloud). This agent never approves, never blocks, never merges. Generated content: verify before acting._",
    `${reviewHeadMarker(input.kind, input.headSha)}\n${MARKER}`,
  );
  return sections.join("\n\n");
}

export function withCoverage(summary: string, skippedList: readonly string[]): string {
  const coverage = renderCoverage(skippedList);
  return coverage ? `${summary}\n\n${coverage}` : summary;
}

/** "Not reviewed" section so a quiet review never reads as full coverage. */
function renderCoverage(skippedList: readonly string[]): string {
  if (skippedList.length === 0) return "";
  return ["**Not reviewed:**", ...fitLines(skippedList.map((s) => `- ${sanitizeMarkdown(s)}`), SKIPPED_BUDGET)].join("\n");
}

/** Keep items until the budget is exhausted; note how many were omitted. */
export function fitLines(lines: readonly string[], budget: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = lines.length - kept.length;
  return omitted > 0 ? [...kept, `- … ${omitted} more omitted (comment size limit)`] : kept;
}
