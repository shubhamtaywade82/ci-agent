/**
 * The pure half of the reported-issue repair: which files may be read as candidates, how proposed
 * exact-match edits are verified against real content, and the last path check before a tree is written.
 * Free of I/O, so the policy is testable without GitHub or Ollama. The repair orchestrator supplies the
 * transport.
 *
 * Path policy is the manifest's: canonical repo-relative paths only, the always-deny rules (workflows,
 * lockfiles, secrets, migrations), the manifest denyPaths, then the manifest allowPaths.
 *
 * Ported from the kit's ci-agent (tools/ci-agent/src/edit-policy.ts and security-guards.ts).
 */

import type { AgentManifest } from "./manifest.js";
import { matchesAny } from "./glob.js";
import { isDeniedPath, normalizeRepoPath } from "./policy.js";

export const MAX_CANDIDATE_FILES = 8;

export interface CandidateFile {
  readonly path: string;
  readonly content: string;
}

/** One exact-match edit: `oldString` must occur exactly once in the file, and is replaced by `newString`. */
export interface IssueRepairEdit {
  readonly path: string;
  readonly explanation: string;
  readonly oldString: string;
  readonly newString: string;
}

export interface IssueRepairProposal {
  readonly title: string;
  readonly body: string;
  readonly edits: readonly IssueRepairEdit[];
}

export interface AppliedEdits {
  readonly applied: readonly IssueRepairEdit[];
  readonly rejected: ReadonlyArray<{ path: string; reason: string }>;
  /** Final content per changed path (same-file edits folded in order). */
  readonly folded: ReadonlyMap<string, string>;
}

export interface PinnedEdits extends AppliedEdits {
  /** The default-branch head the fix commit sits on. Every candidate was read at this sha. */
  readonly baseSha: string;
}

export interface HeadTransport {
  readonly head: () => Promise<string>;
  /** Content at a sha, or null when the file does not exist there. */
  readonly read: (path: string, sha: string) => Promise<string | null>;
}

export type PathVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** The one path decision for a repair edit. A denied path never reaches the git data API. */
export function pathVerdict(manifest: AgentManifest, path: string): PathVerdict {
  const canonical = normalizeRepoPath(path);
  if (canonical === null || canonical !== path) return { allowed: false, reason: "not a canonical repo-relative path" };
  if (isDeniedPath(canonical)) return { allowed: false, reason: "matched the always-deny rules" };
  if (matchesAny(path, manifest.policy.denyPaths)) return { allowed: false, reason: "matched denyPaths" };
  if (!matchesAny(path, manifest.policy.allowPaths)) return { allowed: false, reason: "not covered by allowPaths" };
  return { allowed: true };
}

/**
 * Candidate files the issue names, read at the default branch. The policy is checked before the fetch, so a
 * denied path never reaches the API. Missing and oversized files are not candidates: exact-match editing of a
 * huge file is unsafe.
 */
export async function selectCandidates(
  paths: readonly string[],
  manifest: AgentManifest,
  fetchContent: (path: string) => Promise<string | null>,
): Promise<CandidateFile[]> {
  const candidates: CandidateFile[] = [];
  for (const path of [...paths].sort()) {
    if (candidates.length >= MAX_CANDIDATE_FILES) break;
    if (!pathVerdict(manifest, path).allowed) continue;
    const content = await fetchContent(path);
    if (content === null) continue;
    if (content.length > manifest.modes.issueRepair.maxEditBytes) continue;
    candidates.push({ path, content });
  }
  return candidates;
}

type EditOutcome = { readonly next: string } | { readonly reason: string };

function applyOne(content: string, edit: IssueRepairEdit): EditOutcome {
  const occurrences = content.split(edit.oldString).length - 1;
  if (occurrences === 0) return { reason: "oldString not found in the file (stale proposal)" };
  if (occurrences > 1) return { reason: `oldString matches ${occurrences} times — ambiguous edit refused` };
  // A function replacement keeps "$&" and "$1" in the model's text literal.
  const next = content.replace(edit.oldString, () => edit.newString);
  return next === content ? { reason: "replacement produced no change" } : { next };
}

/** Verifies every edit against real content and folds same-file edits in order. */
export function applyEdits(
  proposal: IssueRepairProposal,
  candidates: readonly CandidateFile[],
  manifest: AgentManifest,
): AppliedEdits {
  const byPath = new Map(candidates.map((c) => [c.path, c.content] as const));
  const folded = new Map<string, string>();
  const applied: IssueRepairEdit[] = [];
  const rejected: Array<{ path: string; reason: string }> = [];

  for (const edit of proposal.edits) {
    const verdict = pathVerdict(manifest, edit.path);
    if (!verdict.allowed) {
      rejected.push({ path: edit.path, reason: verdict.reason });
      continue;
    }
    const original = byPath.get(edit.path);
    if (original === undefined) {
      rejected.push({ path: edit.path, reason: "file content was not available at the default branch" });
      continue;
    }
    const outcome = applyOne(folded.get(edit.path) ?? original, edit);
    if ("reason" in outcome) {
      rejected.push({ path: edit.path, reason: outcome.reason });
      continue;
    }
    folded.set(edit.path, outcome.next);
    applied.push(edit);
  }
  return { applied, rejected, folded };
}

/**
 * Verifies a proposal against the head the commit will be parented on, not against the snapshot the model
 * saw. The parent, the candidate contents and the exact-match check all come from one sha. A default-branch
 * change to a candidate file is kept, and an edit that change invalidates is refused. Reading the snapshot
 * again after the model call would let the commit revert that change.
 */
export async function applyEditsAtHead(
  proposal: IssueRepairProposal,
  paths: readonly string[],
  manifest: AgentManifest,
  transport: HeadTransport,
): Promise<PinnedEdits> {
  const baseSha = await transport.head();
  const candidates = await selectCandidates(paths, manifest, (path) => transport.read(path, baseSha));
  return { baseSha, ...applyEdits(proposal, candidates, manifest) };
}

/** Last check before a tree is written. Any path that would fail policy aborts the run, so nothing partial is committed. */
export function assertPatchablePaths(paths: Iterable<string>, manifest: AgentManifest): void {
  for (const path of paths) {
    const verdict = pathVerdict(manifest, path);
    if (!verdict.allowed) throw new Error(`refusing to write ${JSON.stringify(path)}: ${verdict.reason}`);
  }
}
