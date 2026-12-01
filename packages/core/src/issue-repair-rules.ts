/**
 * The pure rules of the reported-issue repair: which issue is next, whether it is eligible, how attempts are
 * counted from Bot-authored markers, and how branches and paths are named. No I/O, so every rule is testable.
 */

import { normalizeRepoPath } from "./policy.js";
import type { IssueCommentSummary, IssueSummary } from "./types.js";

/** Branch prefix for repair branches. The host adapter refuses any other prefix. */
export const REPAIR_BRANCH_PREFIX = "nemesis-agent/issue";
/** The prefix the kit's own repair branches used. Open PRs under it still count as an open repair. */
const LEGACY_BRANCH_PREFIX = "ai-autofix/issue";

const UNRANKED = 5;
const RANK: Readonly<Record<string, number>> = {
  "priority:p0": 0,
  "priority:p1": 1,
  "priority:p2": 2,
  "priority:p3": 3,
  "severity:blocker": 0,
  "severity:critical": 0,
  "severity:major": 1,
  "severity:high": 1,
  "severity:minor": 2,
  "severity:medium": 2,
  "severity:nit": 3,
  "severity:low": 3,
  "severity:info": 4,
};

/** 0 is most urgent. Issues with no priority or severity label rank after every labelled one. */
export function priorityRank(labels: readonly string[]): number {
  const ranks = labels.flatMap((l) => (RANK[l] !== undefined ? [RANK[l]] : []));
  return ranks.length > 0 ? Math.min(...ranks) : UNRANKED;
}

/** Priority, then oldest first, then issue number, so the order is deterministic. */
export function rankIssues(issues: readonly IssueSummary[]): IssueSummary[] {
  return [...issues].sort(
    (a, b) =>
      priorityRank(a.labels) - priorityRank(b.labels) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.number - b.number,
  );
}

export type Eligibility = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function eligibility(
  issue: IssueSummary,
  state: { readonly attempts: number; readonly openFixPr: boolean },
  settings: { readonly excludedLabels: readonly string[]; readonly maxAttempts: number },
): Eligibility {
  const excluded = issue.labels.find((l) => settings.excludedLabels.includes(l));
  if (excluded !== undefined) return { ok: false, reason: `labelled '${excluded}'` };
  if (state.openFixPr) return { ok: false, reason: "a fix PR for this issue is already open" };
  if (state.attempts >= settings.maxAttempts) {
    return { ok: false, reason: `attempt cap reached (${state.attempts} of ${settings.maxAttempts})` };
  }
  return { ok: true };
}

/** A branch unique to one run: a branch left by a run that died must never block a later attempt. */
export function fixBranchFor(issueNumber: number, attempt: number, unique: string): string {
  return `${REPAIR_BRANCH_PREFIX}-${issueNumber}-attempt-${attempt}-${unique}`;
}

export function hasOpenFixPr(issueNumber: number, openHeadRefs: readonly string[]): boolean {
  return openHeadRefs.some(
    (ref) => ref.startsWith(`${REPAIR_BRANCH_PREFIX}-${issueNumber}-`) || ref.startsWith(`${LEGACY_BRANCH_PREFIX}-${issueNumber}-`),
  );
}

export type AttemptOutcome = "started" | "pr" | "no-patch" | "error";

/** Written as soon as an attempt starts, and updated with its outcome. */
export function attemptMarker(issueNumber: number, attempt: number, outcome: AttemptOutcome): string {
  return `<!-- ai-autofix issue=${issueNumber} attempt=${attempt} outcome=${outcome} -->`;
}

/**
 * Attempts so far: the highest attempt number this agent recorded on the issue. Only Bot-authored comments
 * count. Anyone who can comment on an issue can type a marker, and an invented one must not exhaust the cap.
 */
export function countAttempts(issueNumber: number, comments: ReadonlyArray<Pick<IssueCommentSummary, "body" | "fromBot">>): number {
  const marker = new RegExp(`<!-- ai-autofix issue=${issueNumber} attempt=(\\d+) outcome=[a-z-]+ -->`, "g");
  let highest = 0;
  for (const { body, fromBot } of comments) {
    if (!fromBot) continue;
    for (const match of body.matchAll(marker)) highest = Math.max(highest, Number(match[1]));
  }
  return highest;
}

const PATH_TOKEN = /(?:^|[\s`'"([])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=[\s`'")\],:;.]|$)/g;

/** Canonical repo-relative paths an issue names, in order of first mention, at most `max`. */
export function pathsMentionedIn(text: string, max: number): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(PATH_TOKEN)) {
    const candidate = match[1] ?? "";
    if (candidate.includes("://") || normalizeRepoPath(candidate) !== candidate) continue;
    if (!out.includes(candidate)) out.push(candidate);
    if (out.length >= max) break;
  }
  return out;
}

const CLOSING_REFERENCE = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)(\s*:?\s*)#(\d+)/gi;

/**
 * Model text is written into commits and PR bodies. A closing keyword before an issue reference ("Fixes #12")
 * would close that unrelated issue when a person merges the PR, so the '#' is separated from the number. The
 * reference stays readable; GitHub no longer parses it as a closing keyword.
 */
export function neutraliseClosingKeywords(text: string): string {
  return text.replace(CLOSING_REFERENCE, (_m, verb: string, _e: string | undefined, sep: string, n: string) => `${verb}${sep}#\u200b${n}`);
}
