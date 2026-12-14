/**
 * Verification of candidate findings. The reviewer proposes; a second call judges each candidate
 * against its chunk and repository context. A verdict is accepted only when every quote in its
 * evidence appears verbatim, once layout is normalized, in the source the evidence names, and every path
 * it declares absent is missing at the pinned ref. A verifier can therefore cite code that exists,
 * and assert that something is missing only where the repository confirms it.
 */

import { Ajv } from "ajv";
import type { ReviewChunk } from "./review-chunks.js";
import type { ContextFile } from "./review-context.js";

/** Verifier calls per run. A candidate whose verdict asks for repository files takes a second call. Candidates past the budget are dropped and counted as not verified. */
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
    absence: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        properties: { path: { type: "string", minLength: 1, maxLength: 512 } },
        required: ["path"],
        additionalProperties: false,
      },
    },
    /** Admits more than the harness reads (review-evidence.ts), so an excess is recorded rather than failing the chunk. */
    requests: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: { path: { type: "string", minLength: 1, maxLength: 512 } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "reason", "evidence", "absence", "requests"],
  additionalProperties: false,
} as const;

export type Verdict = "confirmed" | "refuted" | "unverifiable";

/** Where a path a verdict declares absent stands at the pinned ref. */
export type AbsenceStatus = "missing" | "present" | "unavailable" | "invalid";
/** Status of each declared absent path, keyed by path. A path with no entry was never checked. */
export type AbsenceCheck = ReadonlyMap<string, AbsenceStatus>;

interface VerificationResult {
  verdict: Verdict;
  reason: string;
  evidence: Array<{ path: string; quote: string }>;
  absence: Array<{ path: string }>;
  requests: Array<{ path: string }>;
}

export interface Judgement {
  verdict: Verdict;
  /** Set when the verdict was downgraded to `unverifiable`. Names a schema path, an evidence path or a declared absent path only. */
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

/** A comment marker that opens a line: `//` or `#` followed by a space. A wrapped comment repeats it on each line. */
const LINE_MARKER = /^\s*(?:\/\/+|#\s)\s*/;

/**
 * The text a quote is matched on. Only layout is removed: a comment marker that opens a line, whitespace, spacing just
 * inside a bracket, and a comma that precedes a closing bracket or ends the text. Both sides get the same treatment,
 * so a quote ending in a comma matches a source where that comma sits before a closing bracket. Words and operators
 * are kept, so a changed word still fails.
 */
function normalizeText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(LINE_MARKER, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([([{]) /g, "$1")
    .replace(/ ([)\]}])/g, "$1")
    .replace(/,(?=[)\]}]|$)/g, "");
}

/** True when some source contains the quote verbatim, once both are normalized by `normalizeText`. */
export function quoteSupported(quote: string, texts: readonly string[]): boolean {
  const needle = normalizeText(quote);
  return needle.length >= MIN_QUOTE_CHARS && texts.some((text) => normalizeText(text).includes(needle));
}

/**
 * Schema first; then every evidence quote must be found in the source its path names; then every declared
 * absent path must be missing at the ref. Anything else is downgraded to unverifiable.
 */
export function judgeVerification(raw: unknown, sources: EvidenceSources, absence: AbsenceCheck = new Map()): Judgement {
  if (!validateVerification(raw)) {
    return { verdict: "unverifiable", problem: `schema: ${ajv.errorsText(validateVerification.errors)}` };
  }
  const { verdict, evidence, absence: declared } = raw as VerificationResult;
  const unsupported = evidence.find((item) => !quoteSupported(item.quote, sources.get(item.path) ?? []));
  if (unsupported !== undefined) {
    return { verdict: "unverifiable", problem: `evidence not found verbatim in ${unsupported.path}` };
  }
  for (const { path } of declared) {
    const status = absence.get(path);
    if (status !== "missing") {
      return { verdict: "unverifiable", problem: `absence not established for ${path} (${status ?? "unchecked"})` };
    }
  }
  return { verdict };
}

/** True when the payload matches the verification schema. Callers check this before trusting any list in it. */
export function conformsToSchema(raw: unknown): boolean {
  return validateVerification(raw);
}

/**
 * The paths in the list under `key`, in order. Entries that are not `{ path: string }` are skipped; callers that
 * need a well-formed list check the schema first.
 */
export function listedPaths(raw: unknown, key: "absence" | "requests"): string[] {
  const list = (raw as Partial<Record<"absence" | "requests", unknown>> | null | undefined)?.[key];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    const path = (item as { path?: unknown } | null)?.path;
    return typeof path === "string" ? [path] : [];
  });
}
