/**
 * Verification of one candidate. The verifier judges the candidate against the code it was shown. When its verdict
 * rests on repository code it was not shown, it lists up to four paths; the harness reads them at the PR head and
 * asks once more with those files added. That second answer is final, and the requests in it are ignored. A second
 * call is made only when at least one requested file was read, since it would otherwise repeat the first answer. A
 * verdict that asks for code the harness cannot show, or that cannot fetch what it asked for, is withheld as
 * unverifiable, because nothing it rests on was checked.
 */

import { estimateTokens, sha256 } from "./fingerprint.js";
import { redactSecrets } from "./glob.js";
import { classifyLlmUnavailable } from "./llm-errors.js";
import { absenceChecks } from "./review-absence.js";
import type { ReviewChunk } from "./review-chunks.js";
import { appendFiles, contextBudget, renderContext, type ContextCache, type ReviewContext } from "./review-context.js";
import { evidenceNotes, resolveRequests } from "./review-evidence.js";
import { VERIFY_PROMPT_VERSION, buildVerifySystemPrompt, buildVerifyUserPrompt } from "./review-prompt.js";
import { VERIFICATION_RESULT_SCHEMA, conformsToSchema, evidenceSources, judgeVerification, listedPaths, type Judgement } from "./review-verify.js";
import { verifierView, type VerifierView } from "./review-verify-context.js";
import type { AgentAuditEvent, LlmPort, PullRequestRef, ReviewFinding } from "./types.js";

/** A failed verifier call. It fails the chunk, so nothing the chunk produced is posted. */
export interface VerifyFailure {
  error: string;
  transport: boolean;
}

/** What one candidate's verification uses: the head reads, the verifier, the run's budget and its audit trail. */
export interface VerifyRun {
  pr: PullRequestRef;
  cache: ContextCache;
  verifier: LlmPort;
  redactPaths: readonly string[];
  maxInputTokens: number;
  /** Takes one verifier call from the run's budget. False when none is left. */
  take: () => boolean;
  log: (event: AgentAuditEvent["event"], extra: Partial<AgentAuditEvent>) => Promise<void>;
}

/** One answered call: the view it was asked on, the raw answer, and the verdict judged from it. */
interface Answer {
  view: VerifierView;
  raw: unknown;
  judged: Judgement;
}

/**
 * Judge one candidate. The caller has already taken the budget unit for the first call. The verdict is the first
 * answer's, unless that answer asked for files that were read: then the second answer decides.
 */
export async function runVerification(
  run: VerifyRun,
  chunk: ReviewChunk,
  context: ReviewContext,
  candidate: ReviewFinding,
): Promise<Judgement | VerifyFailure> {
  const first = await ask(run, chunk, candidate, 1, await prepare(run, chunk, candidate, context, ""));
  if ("error" in first) return first;
  const paths = conformsToSchema(first.raw) ? listedPaths(first.raw, "requests") : [];
  return paths.length === 0 ? first.judged : secondLook(run, chunk, candidate, first, paths);
}

/** The second and final call, made on the files the first answer asked for, when at least one of them was read. */
async function secondLook(
  run: VerifyRun,
  chunk: ReviewChunk,
  candidate: ReviewFinding,
  first: Answer,
  paths: string[],
): Promise<Judgement | VerifyFailure> {
  const res = await resolveRequests({
    cache: run.cache,
    paths,
    shown: new Set(first.view.context.files.map((f) => f.path)),
    redactPaths: run.redactPaths,
  });
  if (res.files.length === 0) {
    // Nothing new to show, so a second call would repeat the first. A failed fetch leaves the evidence unknown instead.
    return res.unavailable.length > 0 ? unanswered(run, chunk, candidate, "unavailable", 1) : first.judged;
  }
  const notes = evidenceNotes(res);
  // The requested files get what the prompt has left once the shown code and the notes are counted.
  const base = buildVerifyUserPrompt(run.pr, chunk, candidate, joinSections(renderContext(first.view.context), notes)).length;
  const context = appendFiles(first.view.context, res.files, contextBudget(base, run.maxInputTokens));
  if (context.files.length === first.view.context.files.length) return unanswered(run, chunk, candidate, "size", 2);
  const view = await prepare(run, chunk, candidate, context, notes);
  if (estimateTokens(view.user) > run.maxInputTokens) return unanswered(run, chunk, candidate, "size", 2);
  if (!run.take()) return unanswered(run, chunk, candidate, "budget", 2);
  const second = await ask(run, chunk, candidate, 2, view);
  return "error" in second ? second : second.judged;
}

/** A verdict whose requested code is not shown, or cannot be fetched, is withheld: the code it rests on was never checked. */
async function unanswered(
  run: VerifyRun,
  chunk: ReviewChunk,
  candidate: ReviewFinding,
  reason: "budget" | "size" | "unavailable",
  round: 1 | 2,
): Promise<Judgement> {
  const problem = `evidence request not answered (${reason})`;
  await run.log("llm-reject", { outcome: "failed", detail: { ...locate(chunk, candidate, round), verdict: "unverifiable", problem } });
  return { verdict: "unverifiable", problem };
}

/** One verifier call: the audit trail on both sides, the absence and quote checks, and the verdict judged from the answer. */
async function ask(run: VerifyRun, chunk: ReviewChunk, candidate: ReviewFinding, round: 1 | 2, view: VerifierView): Promise<Answer | VerifyFailure> {
  const user = view.user;
  const inputHash = sha256(user);
  const where = locate(chunk, candidate, round);
  await run.log("llm-request", {
    promptVersion: VERIFY_PROMPT_VERSION,
    inputHash,
    detail: { ...where, tokens: estimateTokens(user), cited: view.cited, shown: view.context.files.length },
  });
  let raw: unknown;
  try {
    raw = await run.verifier.structured({ schema: VERIFICATION_RESULT_SCHEMA, system: buildVerifySystemPrompt(), user: redactSecrets(user), maxInputTokens: run.maxInputTokens });
  } catch (err) {
    const unavailable = classifyLlmUnavailable(err);
    if (unavailable) {
      await run.log("llm-reject", {
        outcome: "skipped",
        detail: { ...where, kind: unavailable.kind, status: unavailable.status, error: unavailable.message },
      });
      throw unavailable;
    }
    await run.log("llm-reject", { outcome: "failed", detail: { ...where, error: String(err) } });
    return { error: `fail-closed: verification of chunk ${chunk.label} failed: ${String(err)}`, transport: true };
  }
  const absence = await absenceChecks(run.cache, raw);
  const judged = judgeVerification(raw, evidenceSources(chunk, view.context.files), absence);
  if (judged.problem !== undefined) {
    await run.log("llm-reject", { outcome: "failed", detail: { ...where, verdict: judged.verdict, problem: judged.problem } });
  } else {
    await run.log("llm-response", {
      promptVersion: VERIFY_PROMPT_VERSION,
      inputHash,
      outputHash: sha256(JSON.stringify(raw)),
      usage: usageOf(raw),
      detail: { ...where, verdict: judged.verdict, requests: listedPaths(raw, "requests").length },
    });
  }
  return { view, raw, judged };
}

/** The view for one call: the shown context, with the cited file in full when the prompt still fits. */
function prepare(run: VerifyRun, chunk: ReviewChunk, candidate: ReviewFinding, context: ReviewContext, notes: string): Promise<VerifierView> {
  return verifierView({
    cache: run.cache,
    cited: candidate.path,
    context,
    redactPaths: run.redactPaths,
    maxInputTokens: run.maxInputTokens,
    prompt: (shown) => buildVerifyUserPrompt(run.pr, chunk, candidate, joinSections(renderContext(shown), notes)),
  });
}

function locate(chunk: ReviewChunk, candidate: ReviewFinding, round: 1 | 2): Record<string, unknown> {
  return { stage: "verify", round, chunk: chunk.label, id: chunk.id, path: candidate.path, line: candidate.line };
}

/** Blank parts are dropped, so an empty context or note adds no separator to the prompt. */
function joinSections(...parts: string[]): string {
  return parts.filter((part) => part !== "").join("\n\n");
}

function usageOf(raw: unknown): AgentAuditEvent["usage"] {
  return (raw as { __usage?: AgentAuditEvent["usage"] }).__usage;
}
