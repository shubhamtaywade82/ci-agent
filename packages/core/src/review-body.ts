/**
 * Rendering for the review body and the ledger summary. Pure string building, no I/O.
 * The marker is defined here so the renderer does not depend on the review orchestrator.
 */
import { sanitizeMarkdown } from "./text.js";

export const MARKER = "<!-- nemesis-ci-agent:v1 -->";

const FINDINGS_BUDGET = 40_000;
const SKIPPED_BUDGET = 10_000;
const SUMMARY_BUDGET = 10_000;

export function renderReviewBody(
  fresh: { path: string; line: number; endLine?: number; severity: string; message: string }[],
  chunks: number,
  skippedList: string[],
  options: { inline: boolean },
): string {
  const findingsLines = fresh.map((f) => {
    const location = f.endLine !== undefined ? `${f.line}-${f.endLine}` : `${f.line}`;
    return `- **${f.severity}** ${sanitizeMarkdown(`${f.path}:${location}`)} — ${sanitizeMarkdown(f.message)}`;
  });
  const kept = fitLines(findingsLines, FINDINGS_BUDGET);
  const coverage = renderCoverage(skippedList);
  const header = `Reviewed ${chunks} diff chunk(s); ${fresh.length} finding(s).`;
  const inlineNote = options.inline
    ? []
    : ["Inline comments could not be placed on the diff, so the findings are listed here.", ""];
  return [
    "### nemesis ci-agent — review",
    "",
    header,
    "",
    ...inlineNote,
    `${fresh.length} finding(s):`,
    "",
    ...kept,
    "",
    coverage,
    "",
    "Deterministic checks (typecheck/lint/tests) remain authoritative; this review is advisory only.",
    MARKER,
  ]
    .filter((s) => s !== "")
    .join("\n");
}

export function withCoverage(summary: string, skippedList: string[]): string {
  const coverage = renderCoverage(skippedList);
  return coverage ? `${summary}\n\n${coverage}` : summary;
}

/** "Not reviewed" section so a quiet review never reads as full coverage. */
function renderCoverage(skippedList: string[]): string {
  if (skippedList.length === 0) return "";
  return ["**Not reviewed:**", ...fitLines(skippedList.map((s) => `- ${sanitizeMarkdown(s)}`), SKIPPED_BUDGET)].join("\n");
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
