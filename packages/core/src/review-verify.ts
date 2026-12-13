/**
 * Verification of candidate findings. The reviewer proposes; a second call judges each candidate
 * against its chunk and repository context. A verdict is accepted only when every quote in its
 * evidence appears verbatim (whitespace-normalized) in the source the evidence names. A verifier can
 * therefore cite code that exists, but it cannot assert code that does not.
 */

import { Ajv } from "ajv";
import type { ReviewChunk } from "./review-chunks.js";
import type { ContextFile } from "./review-context.js";

/** Candidates verified per run. Candidates beyond this are dropped and counted as not verified. */
export const MAX_VERIFICATIONS_PER_RUN = 40;
export const MIN_QUOTE_CHARS = 8;
/** The margin the diff renderer prepends: `<marker> <line number or ----> | `. */
const MARGIN = /^[+\- ] (?: *\d+|----) \| /;

export const VERIFICATION_RESULT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { enum: ["confirmed", "refuted", "unverifiable"] },
    reason: { type: "string", minLength: 1, maxLength: 1000 },
    evidence: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, maxLength: 512 },
          quote: { type: "string", minLength: 8, maxLength: 500 },
        },
        required: ["path", "quote"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "reason", "evidence"],
  additionalProperties: false,
} as const;

export type Verdict = "confirmed" | "refuted" | "unverifiable";

interface VerificationResult {
  verdict: Verdict;
  reason: string;
  evidence: Array<{ path: string; quote: string }>;
}

export interface Judgement {
  verdict: Verdict;
  /** Set when the verdict was downgraded to `unverifiable`. Names a schema path or an evidence path only. */
  problem?: string;
}

const ajv = new Ajv({ allErrors: true });
const validateVerification = ajv.compile(VERIFICATION_RESULT_SCHEMA);

/** Text each evidence path may quote from: the chunk's own code (margins removed) and each shown file. */
export type EvidenceSources = ReadonlyMap<string, readonly string[]>;

export function evidenceSources(chunk: ReviewChunk, files: readonly ContextFile[]): EvidenceSources {
  const sources = new Map<string, string[]>();
  const add = (path: string, text: string): void => {
    sources.set(path, [...(sources.get(path) ?? []), text]);
  };
  add(chunk.path, stripMargins(chunk.content));
  for (const file of files) add(file.path, file.content);
  return sources;
}

/** Removes the diff margin so a quote matches the code itself. Lines without a margin pass through. */
export function stripMargins(content: string): string {
  return content
    .split("\n")
    .map((line) => line.replace(MARGIN, ""))
    .join("\n");
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** True when some source contains the quote verbatim, after whitespace is normalized. */
export function quoteSupported(quote: string, texts: readonly string[]): boolean {
  const needle = squash(quote);
  return needle.length >= MIN_QUOTE_CHARS && texts.some((text) => squash(text).includes(needle));
}

/** Schema first; then every evidence quote must be found in the source its path names. */
export function judgeVerification(raw: unknown, sources: EvidenceSources): Judgement {
  if (!validateVerification(raw)) {
    return { verdict: "unverifiable", problem: `schema: ${ajv.errorsText(validateVerification.errors)}` };
  }
  const { verdict, evidence } = raw as VerificationResult;
  const unsupported = evidence.find((item) => !quoteSupported(item.quote, sources.get(item.path) ?? []));
  if (unsupported !== undefined) {
    return { verdict: "unverifiable", problem: `evidence not found verbatim in ${unsupported.path}` };
  }
  return { verdict };
}
