/**
 * Per-batch pipeline. For each chunk: build its repository context, ask the reviewer, anchor the
 * findings to added lines, then verify each candidate. A chunk contributes findings only when every
 * step succeeds. A transport failure at any step leaves the chunk uncovered, so the next run retries it.
 */

import { Ajv } from "ajv";
import { buildAnchorLines, resolveAnchoredLine, resolveEndLine } from "./diff.js";
import { estimateTokens, sha256 } from "./fingerprint.js";
import { redactSecrets } from "./glob.js";
import type { AgentManifest } from "./manifest.js";
import { REVIEW_RESULT_SCHEMA } from "./schemas.js";
import { addTally, emptyTally, type VerificationTally } from "./review-coverage.js";
import { buildChunkContext, contextBudget, contextStats, emptyContext, renderContext, type ContextCache, type ReviewContext } from "./review-context.js";
import type { ReviewChunk } from "./review-chunks.js";
import { PROMPT_VERSION, VERIFY_PROMPT_VERSION, buildSystemPrompt, buildUserPrompt, buildVerifySystemPrompt, buildVerifyUserPrompt } from "./review-prompt.js";
import type { ReviewRequest } from "./review-request.js";
import { VERIFICATION_RESULT_SCHEMA, evidenceSources, judgeVerification, type EvidenceSources, type Judgement } from "./review-verify.js";
import type { AgentAuditEvent, AuditStore, LlmPort, PullRequestRef, RepoHost, ReviewFinding, ReviewResult } from "./types.js";

/** Consecutive provider errors that stop a batch early: the provider is likely down, not the chunk. */
const MAX_CONSECUTIVE_TRANSPORT_FAILURES = 2;
const SEVERITY_RANK: Record<ReviewFinding["severity"], number> = { blocker: 0, major: 1, minor: 2, nit: 3, info: 4 };

const ajv = new Ajv({ allErrors: true });
const validateReview = ajv.compile(REVIEW_RESULT_SCHEMA);

type AnchorLines = ReturnType<typeof buildAnchorLines>;

export interface ReviewDeps {
  host: RepoHost;
  llm: LlmPort;
  /** Judges candidate findings. Defaults to `llm`. */
  verifier?: LlmPort;
  audit: AuditStore;
  manifest: AgentManifest;
  now?: () => Date;
  reviewRequest?: ReviewRequest;
}

export interface RunContext {
  pr: PullRequestRef;
  deps: ReviewDeps;
  request: ReviewRequest;
  repo: string;
  task: string;
  /** Head-file reads shared by every chunk of the run. */
  files: ContextCache;
  /** Verification calls left in this run. */
  verifyLeft: number;
}

export interface BatchResult {
  findings: ReviewFinding[];
  reviewed: ReviewChunk[];
  failed: ReviewChunk[];
  /** Chunks of the batch not attempted because the run stopped early. */
  unattempted: ReviewChunk[];
  tally: VerificationTally;
}

interface ChunkFailure {
  error: string;
  transport: boolean;
}

interface ReviewedChunk {
  result: ReviewResult;
  context: ReviewContext;
}

interface VerifiedChunk {
  findings: ReviewFinding[];
  tally: VerificationTally;
}

/**
 * Review each chunk independently. A failed chunk is audited and left uncovered; the run stops early
 * after repeated transport failures. If nothing in a non-empty batch succeeds, fail closed.
 */
export async function reviewBatch(ctx: RunContext, batch: ReviewChunk[], anchors: AnchorLines): Promise<BatchResult> {
  const out: BatchResult = { findings: [], reviewed: [], failed: [], unattempted: [], tally: emptyTally() };
  const errors: string[] = [];
  let consecutive = 0;
  for (const [i, chunk] of batch.entries()) {
    if (consecutive >= MAX_CONSECUTIVE_TRANSPORT_FAILURES) {
      out.unattempted = batch.slice(i);
      break;
    }
    const outcome = await processChunk(ctx, chunk, anchors);
    if ("error" in outcome) {
      errors.push(outcome.error);
      out.failed.push(chunk);
      consecutive = outcome.transport ? consecutive + 1 : 0;
      continue;
    }
    consecutive = 0;
    out.reviewed.push(chunk);
    out.findings.push(...outcome.findings);
    out.tally = addTally(out.tally, outcome.tally);
  }
  if (batch.length > 0 && out.reviewed.length === 0) throw new Error(errors[0] ?? "fail-closed: no chunk reviewed");
  return out;
}

/** Review, anchor and verify one chunk. Any step that fails fails the whole chunk. */
async function processChunk(ctx: RunContext, chunk: ReviewChunk, anchors: AnchorLines): Promise<VerifiedChunk | ChunkFailure> {
  const reviewed = await reviewChunk(ctx, chunk);
  if ("error" in reviewed) return reviewed;
  return verifyChunk(ctx, chunk, reviewed.context, anchorFindings(reviewed.result, anchors));
}

/** One reviewer call. Returns the validated result with the context it was shown, or the audited failure. */
async function reviewChunk(ctx: RunContext, chunk: ReviewChunk): Promise<ReviewedChunk | ChunkFailure> {
  const { llm, manifest } = ctx.deps;
  const maxInputTokens = manifest.modes.review.maxInputTokens;
  const bare = buildUserPrompt(ctx.pr, chunk, "");
  const fetched = await buildChunkContext({
    cache: ctx.files,
    path: chunk.path,
    chunkContent: chunk.content,
    redactPaths: manifest.dataPolicy.redactPaths,
    budgetChars: contextBudget(bare.length, maxInputTokens),
  });
  const withContext = buildUserPrompt(ctx.pr, chunk, renderContext(fetched));
  // Context is advisory: a prompt that would exceed the provider's input limit goes out without it.
  const fits = estimateTokens(withContext) <= maxInputTokens;
  const context = fits ? fetched : emptyContext(chunk.path);
  const user = fits ? withContext : bare;
  const inputHash = sha256(user);
  await logEvent(ctx, "llm-request", {
    promptVersion: PROMPT_VERSION,
    inputHash,
    detail: { chunk: chunk.label, id: chunk.id, tokens: estimateTokens(user), context: contextStats(context), contextDropped: !fits },
  });

  let raw: unknown;
  try {
    raw = await llm.structured({ schema: REVIEW_RESULT_SCHEMA, system: buildSystemPrompt(ctx.request), user: redactSecrets(user), maxInputTokens });
  } catch (err) {
    await logEvent(ctx, "llm-reject", { outcome: "failed", detail: { chunk: chunk.label, id: chunk.id, error: String(err) } });
    return { error: `fail-closed: chunk ${chunk.label}: ${String(err)}`, transport: true };
  }
  if (!validateReview(raw)) {
    // The validator's messages name the schema path only (never the model's text), so the job log can say why.
    const errors = ajv.errorsText(validateReview.errors);
    await logEvent(ctx, "llm-reject", { outcome: "failed", detail: { chunk: chunk.label, id: chunk.id, errors } });
    return { error: `fail-closed: chunk ${chunk.label} failed schema validation: ${errors}`, transport: false };
  }
  const result = raw as ReviewResult;
  await logEvent(ctx, "llm-response", {
    promptVersion: PROMPT_VERSION,
    inputHash,
    outputHash: sha256(JSON.stringify(result)),
    usage: extractUsage(raw),
    detail: { chunk: chunk.label, id: chunk.id, findings: result.findings.length },
  });
  return { result, context };
}

/**
 * Verify one chunk's candidates, most severe first. The run's verification budget is shared, so
 * candidates past it are counted as not verified and never posted.
 */
async function verifyChunk(ctx: RunContext, chunk: ReviewChunk, context: ReviewContext, candidates: ReviewFinding[]): Promise<VerifiedChunk | ChunkFailure> {
  const sources = evidenceSources(chunk, context.files);
  const ordered = [...candidates].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const out: VerifiedChunk = { findings: [], tally: emptyTally() };
  for (const [i, candidate] of ordered.entries()) {
    if (ctx.verifyLeft <= 0) {
      out.tally.notVerified += ordered.length - i;
      break;
    }
    ctx.verifyLeft -= 1;
    const judged = await verifyCandidate(ctx, chunk, context, candidate, sources);
    if ("error" in judged) return judged;
    out.tally[judged.verdict] += 1;
    if (judged.verdict === "confirmed") out.findings.push(candidate);
  }
  return out;
}

/** One verifier call. Returns the judged verdict, or the audited transport failure. */
async function verifyCandidate(
  ctx: RunContext,
  chunk: ReviewChunk,
  context: ReviewContext,
  candidate: ReviewFinding,
  sources: EvidenceSources,
): Promise<Judgement | ChunkFailure> {
  const verifier = ctx.deps.verifier ?? ctx.deps.llm;
  const maxInputTokens = ctx.deps.manifest.modes.review.maxInputTokens;
  const user = buildVerifyUserPrompt(ctx.pr, chunk, candidate, renderContext(context));
  const inputHash = sha256(user);
  const where = { stage: "verify", chunk: chunk.label, id: chunk.id, path: candidate.path, line: candidate.line };
  await logEvent(ctx, "llm-request", { promptVersion: VERIFY_PROMPT_VERSION, inputHash, detail: { ...where, tokens: estimateTokens(user) } });

  let raw: unknown;
  try {
    raw = await verifier.structured({ schema: VERIFICATION_RESULT_SCHEMA, system: buildVerifySystemPrompt(), user: redactSecrets(user), maxInputTokens });
  } catch (err) {
    await logEvent(ctx, "llm-reject", { outcome: "failed", detail: { ...where, error: String(err) } });
    return { error: `fail-closed: verification of chunk ${chunk.label} failed: ${String(err)}`, transport: true };
  }
  const judged = judgeVerification(raw, sources);
  if (judged.problem !== undefined) {
    await logEvent(ctx, "llm-reject", { outcome: "failed", detail: { ...where, verdict: judged.verdict, problem: judged.problem } });
  } else {
    await logEvent(ctx, "llm-response", {
      promptVersion: VERIFY_PROMPT_VERSION,
      inputHash,
      outputHash: sha256(JSON.stringify(raw)),
      usage: extractUsage(raw),
      detail: { ...where, verdict: judged.verdict },
    });
  }
  return judged;
}

/**
 * Anchor each finding to an added line. A usable quote is authoritative: a unique match moves the
 * finding, and no unique match drops it. Without a quote, fall back to the line filter. Ranges
 * still require every line to be an added line.
 */
function anchorFindings(result: ReviewResult, anchors: AnchorLines): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  for (const f of result.findings) {
    const fileLines = anchors.get(f.path);
    if (!fileLines) continue;
    const line = resolveAnchoredLine(f, fileLines);
    if (line === undefined) continue;
    const endLine = line === f.line ? resolveEndLine(fileLines, line, f.endLine) : undefined;
    out.push({
      path: f.path,
      line,
      ...(endLine !== undefined ? { endLine } : {}),
      severity: f.severity,
      message: f.message,
      ...(f.title !== undefined ? { title: f.title } : {}),
      ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
      ...(f.quote !== undefined ? { quote: f.quote } : {}),
    });
  }
  return out;
}

export async function auditAppend(
  audit: AuditStore,
  repo: string,
  mode: "review",
  task: string,
  event: AgentAuditEvent["event"],
  extra: Partial<AgentAuditEvent> = {},
): Promise<void> {
  await audit.append({ at: new Date().toISOString(), repo, mode, task, event, ...extra });
}

function logEvent(ctx: RunContext, event: AgentAuditEvent["event"], extra: Partial<AgentAuditEvent>): Promise<void> {
  return auditAppend(ctx.deps.audit, ctx.repo, "review", ctx.task, event, extra);
}

function extractUsage(raw: unknown): AgentAuditEvent["usage"] {
  return (raw as { __usage?: AgentAuditEvent["usage"] }).__usage;
}
