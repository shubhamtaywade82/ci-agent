/**
 * Must-fix review findings become issues, so the reported-issue repair (and a person) can pick them up.
 * Only `must-fix` findings are filed; every other kind stays a review comment. A finding keeps one issue:
 * the key is the file and its title, and a near-identical title on the same file counts as the same
 * finding, since the model rewords a defect between pushes. A closed issue is never reopened.
 *
 * Ported from the kit's ci-agent (tools/ci-agent/src/issues/findings.ts). The kit's separate title is the
 * first sentence of the finding's message here, because a core finding has one message.
 */

import { createHash } from "node:crypto";
import { sanitizeMarkdown } from "./text.js";
import type { RepoHost, ReviewFinding, Severity } from "./types.js";

const MARKER = /<!-- ci-agent-finding key=([0-9a-f]{16})(?: file=(\S*))? -->/;
/** Titles on the same file that share at least this much of their words are one finding. */
export const SIMILAR = 0.5;
const TITLE_CHARS = 120;
const STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "not", "from", "that", "this", "are", "was", "but", "into", "when",
]);

const PRIORITY: Readonly<Record<Severity, string>> = {
  blocker: "p0",
  major: "p1",
  minor: "p2",
  nit: "p3",
  info: "p3",
};
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = {
  blocker: 0,
  major: 1,
  minor: 2,
  nit: 3,
  info: 4,
};

/** The finding's title: its first sentence, trimmed to a length an issue title can hold. */
export function titleOf(message: string): string {
  const first = message.trim().split(/(?<=[.!?])\s/)[0] ?? "";
  return (first.length > 0 ? first : message.trim()).replace(/\s+/g, " ").slice(0, TITLE_CHARS);
}

export function findingKey(file: string, title: string): string {
  const normalized = title.trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update(`${file}\u0000${normalized}`).digest("hex").slice(0, 16);
}

export function keyFromFindingBody(body: string): string | undefined {
  return MARKER.exec(body)?.[1];
}

export function fileFromFindingBody(body: string): string | undefined {
  const encoded = MARKER.exec(body)?.[2];
  if (encoded === undefined) return undefined;
  // A hand-edited marker can hold a stray '%'. That must not abort filing for the whole review: the key still
  // matches, which is what dedupe relies on.
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

function wordsOf(title: string): Set<string> {
  const words = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

/** Share of words two titles have in common (Jaccard), from 0 to 1. */
export function titleSimilarity(a: string, b: string): number {
  const wa = wordsOf(a);
  const wb = wordsOf(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return shared / (wa.size + wb.size - shared);
}

/** A finding this repository already has an issue for, open or closed. */
export interface KnownFinding {
  readonly key: string;
  readonly file: string;
  readonly title: string;
}

export interface PlannedFinding {
  readonly key: string;
  readonly finding: ReviewFinding;
}

/**
 * Which must-fix findings to file now: most severe first, capped. A finding is skipped when its key is
 * already filed, or when a filed finding on the same file has nearly the same title.
 */
export function planFindingIssues(
  findings: ReadonlyArray<ReviewFinding>,
  known: ReadonlyArray<KnownFinding>,
  cap: number,
): { readonly create: PlannedFinding[]; readonly skipped: number } {
  const mustFix = findings
    .filter((f) => f.kind === "must-fix")
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const create: PlannedFinding[] = [];
  let skipped = 0;
  for (const finding of mustFix) {
    const title = titleOf(finding.message);
    const key = findingKey(finding.path, title);
    const filed: KnownFinding[] = [
      ...known,
      ...create.map((c) => ({ key: c.key, file: c.finding.path, title: titleOf(c.finding.message) })),
    ];
    const duplicate = filed.some(
      (k) => k.key === key || (k.file === finding.path && titleSimilarity(k.title, title) >= SIMILAR),
    );
    if (duplicate || create.length >= cap) {
      skipped += 1;
      continue;
    }
    create.push({ key, finding });
  }
  return { create, skipped };
}

export interface RenderedFindingIssue {
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
}

export function renderFindingIssue(input: {
  readonly finding: ReviewFinding;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly headSha: string;
  readonly kind: string;
  readonly label: string;
}): RenderedFindingIssue {
  const { finding } = input;
  const title = titleOf(finding.message);
  const key = findingKey(finding.path, title);
  const where = finding.line === undefined ? finding.path : `${finding.path}:${finding.line}`;
  // Everything written here is untrusted (the PR title, the model's text): it is sanitised, which escapes
  // comment openers, so the marker below stays the only one the parser can see.
  const body = [
    "## Finding",
    "",
    `\`${sanitizeMarkdown(where)}\` at \`${input.headSha.slice(0, 7)}\`, found in #${input.prNumber} (${sanitizeMarkdown(input.prTitle)}) by the AI ${sanitizeMarkdown(input.kind)} review.`,
    "",
    sanitizeMarkdown(finding.message),
    ...(finding.replacement === undefined ? [] : ["", `Suggested replacement: \`${sanitizeMarkdown(finding.replacement)}\``]),
    "",
    "## Acceptance criteria",
    "",
    "- The code cited above no longer has this defect, or the author explains why it is not one.",
    "",
    "---",
    `Filed automatically from a must-fix review finding (severity ${finding.severity}). The reported-issue repair can pick this up by priority. A person merges any fix.`,
    "",
    `<!-- ci-agent-finding key=${key} file=${encodeURIComponent(finding.path)} -->`,
    "",
  ].join("\n");
  return {
    key,
    title: `[ai-review] ${title}`.slice(0, 250),
    body,
    labels: [input.label, `priority:${PRIORITY[finding.severity]}`, `type:${input.kind}`],
  };
}

/** Finding issues already in the repository, open or closed, as dedupe keys. */
export async function listKnownFindings(host: RepoHost, label: string): Promise<KnownFinding[]> {
  const issues = await host.listIssues({ state: "all", label });
  return issues.flatMap((issue): KnownFinding[] => {
    const key = keyFromFindingBody(issue.body);
    if (key === undefined) return [];
    return [{ key, file: fileFromFindingBody(issue.body) ?? "", title: issue.title.replace(/^\[ai-review\] /, "") }];
  });
}

export interface OpenFindingIssuesInput {
  readonly findings: ReadonlyArray<ReviewFinding>;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly headSha: string;
  readonly kind: string;
  readonly label: string;
  readonly cap: number;
}

/**
 * Files the must-fix findings of one review as issues. Each finding is checked against a fresh list right
 * before its create, so a review that finished meanwhile is seen. This narrows the list-then-create window;
 * GitHub has no uniqueness constraint on the marker, so it cannot close it entirely.
 */
export async function openFindingIssues(
  host: RepoHost,
  input: OpenFindingIssuesInput,
): Promise<{ readonly created: number; readonly skipped: number }> {
  const plan = planFindingIssues(input.findings, await listKnownFindings(host, input.label), input.cap);
  const ensured = new Set<string>();
  let created = 0;
  for (const planned of plan.create) {
    const latest = await listKnownFindings(host, input.label);
    if (planFindingIssues([planned.finding], latest, 1).create.length === 0) continue;
    const issue = renderFindingIssue({ ...input, finding: planned.finding });
    for (const name of issue.labels) {
      if (!ensured.has(name)) {
        await host.ensureLabel(name);
        ensured.add(name);
      }
    }
    await host.createIssue({ title: issue.title, body: issue.body, labels: [...issue.labels] });
    created += 1;
  }
  return { created, skipped: plan.skipped + (plan.create.length - created) };
}
