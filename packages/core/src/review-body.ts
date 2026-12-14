/**
 * Rendering for the review body and the ledger summary. Pure string building, no I/O.
 * The marker is defined here so the renderer does not depend on the review orchestrator.
 */
import { sanitizeMarkdown } from "./text.js";
import type { ReviewFinding } from "./types.js";
import type { CoverageReport, VerificationTally } from "./review-coverage.js";

export const MARKER = "<!-- nemesis-ci-agent:v1 -->";

const FINDINGS_BUDGET = 40_000;
const SKIPPED_BUDGET = 10_000;
const SUMMARY_BUDGET = 10_000;

/** One inline review comment: severity and title, then the explanation and any suggested fix. */
export function renderInlineComment(f: ReviewFinding): string {
  const head = f.title !== undefined ? `**${f.severity}** · ${sanitizeMarkdown(f.title)}` : `**${f.severity}**`;
  const parts = [head, sanitizeMarkdown(f.message)];
  if (f.suggestion !== undefined) parts.push(`_Suggestion:_ ${sanitizeMarkdown(f.suggestion)}`);
  return parts.join("\n\n");
}

export function renderReviewBody(
  fresh: ReviewFinding[],
  coverage: CoverageReport,
  options: { inline: boolean },
): string {
  const findingsLines = fresh.map((f) => {
    const location = f.endLine !== undefined ? `${f.line}-${f.endLine}` : `${f.line}`;
    const title = f.title !== undefined ? `${sanitizeMarkdown(f.title)}: ` : "";
    return `- **${f.severity}** ${sanitizeMarkdown(`${f.path}:${location}`)} — ${title}${sanitizeMarkdown(f.message)}`;
  });
  const kept = fitLines(findingsLines, FINDINGS_BUDGET);
  const header = [`${coverageHeadline(coverage)}; ${fresh.length} finding(s).`, verificationLine(coverage.verification) ?? ""]
    .filter((s) => s !== "")
    .join("\n\n");
  const inlineNote = options.inline
    ? []
    : ["Inline comments could not be placed on the diff, so the findings are listed here:", ""];
  return [
    "### nemesis ci-agent — review",
    "",
    header,
    "",
    ...inlineNote,
    ...kept,
    "",
    renderCoverageDetail(coverage),
    "",
    "Deterministic checks (typecheck/lint/tests) remain authoritative; this review is advisory only.",
    MARKER,
  ]
    .filter((s) => s !== "")
    .join("\n");
}

export function withCoverage(summary: string, coverage: CoverageReport): string {
  const detail = renderCoverageDetail(coverage);
  return [`${summary} ${coverageHeadline(coverage)}.`, verificationLine(coverage.verification) ?? "", detail]
    .filter((s) => s !== "")
    .join("\n\n");
}

/** How many candidates were confirmed, refuted, or not decided. Absent when there were no candidates. */
export function verificationLine(v: VerificationTally | undefined): string | undefined {
  if (v === undefined) return undefined;
  const total = v.confirmed + v.refuted + v.unverifiable + v.notVerified;
  if (total === 0) return undefined;
  return `Verification: ${v.confirmed} confirmed, ${v.refuted} refuted, ${v.unverifiable} unverifiable, ${v.notVerified} not verified (run budget).`;
}

/** Status first, so a quiet or partial review never reads as full coverage. */
export function coverageHeadline(c: CoverageReport): string {
  const status = c.status === "complete" ? "COMPLETE" : "PARTIAL";
  return `Coverage ${status}: ${c.covered}/${c.total} chunk(s) reviewed (${c.reviewedThisRun} this run)`;
}

/** Pending and failed chunks are listed apart from deliberate exclusions. */
function renderCoverageDetail(c: CoverageReport): string {
  const sections: string[] = [];
  const section = (title: string, items: readonly string[]): void => {
    if (items.length === 0) return;
    sections.push([`**${title} (${items.length}):**`, ...fitLines(items.map((i) => `- ${sanitizeMarkdown(i)}`), SKIPPED_BUDGET)].join("\n"));
  };
  section("Not yet reviewed — resumes on the next run", c.pending);
  section("Failed — model output rejected, retried on the next run", c.failed);
  section("Intentionally excluded", c.excluded);
  return sections.join("\n\n");
}

/** Keep lines until the budget is exhausted; note how many were omitted. */
export function fitLines(lines: string[], budget: number): string[] {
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
