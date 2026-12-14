/**
 * What the verifier is shown of the file a candidate cites. The reviewer's context cuts a large file to its
 * character budget, but a verdict can turn on a comment further down (a stated intent, a documented contract).
 * So the verifier gets the complete cited file whenever its prompt still fits the input limit. A file the data
 * policy redacts, or one the PR head cannot serve, is never sent; the verifier then sees what the reviewer saw.
 */

import { estimateTokens } from "./fingerprint.js";
import { matchesAny } from "./glob.js";
import type { ContextCache, ContextFile, ReviewContext } from "./review-context.js";

export type CitedView = "complete" | "over-budget" | "not-shown";

export interface VerifierViewRequest {
  cache: ContextCache;
  /** The file the candidate cites. */
  cited: string;
  /** What the reviewer was shown for the chunk. */
  context: ReviewContext;
  redactPaths: readonly string[];
  maxInputTokens: number;
  /** The verifier's user prompt for a given context. */
  prompt: (context: ReviewContext) => string;
}

export interface VerifierView {
  user: string;
  /** The context the prompt was built from. Quotes are judged against exactly these files. */
  context: ReviewContext;
  cited: CitedView;
}

export async function verifierView(req: VerifierViewRequest): Promise<VerifierView> {
  const reviewerView = { user: req.prompt(req.context), context: req.context };
  const full = await completeFile(req.cache, req.cited, req.redactPaths);
  if (full === undefined) return { ...reviewerView, cited: "not-shown" };
  const context: ReviewContext = { ...req.context, files: [full, ...req.context.files.filter((f) => f.path !== req.cited)] };
  const user = req.prompt(context);
  // Same rule as the reviewer: a prompt over the input limit goes out without the extra text.
  if (estimateTokens(user) > req.maxInputTokens) return { ...reviewerView, cited: "over-budget" };
  return { user, context, cited: "complete" };
}

async function completeFile(cache: ContextCache, path: string, redactPaths: readonly string[]): Promise<ContextFile | undefined> {
  if (matchesAny(path, redactPaths)) return undefined;
  const got = await cache.fetch(path);
  return got.kind === "found" ? { path, content: got.content, complete: true } : undefined;
}
