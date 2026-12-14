/**
 * Evidence requests: the repository paths a verifier names when its verdict rests on code it was not shown. The
 * harness reads each one at the PR head under the reviewer's rules: a plain repository path, never a redacted one,
 * and each file once. A path resolves the way an import does, so `x.js` names `x.ts`. A name the verifier was
 * already shown, or already read under another name, is not read again. What was not shown, and why, is stated
 * back to the verifier in the notes for its second answer.
 */

import { matchesAny } from "./glob.js";
import { isRepoPath } from "./review-absence.js";
import { candidatePaths, noteLine, type ContextCache, type Pending } from "./review-context.js";

/** Requests read per verdict. Later ones are counted and named as over the limit, not read. */
export const MAX_EVIDENCE_REQUESTS = 4;

export interface EvidenceRequest {
  cache: ContextCache;
  /** Paths in the order the verifier listed them. */
  paths: readonly string[];
  /** Paths the verifier was already shown. Asking for one again reads nothing. */
  shown: ReadonlySet<string>;
  redactPaths: readonly string[];
}

export interface EvidenceResolution {
  /** Files read at the head, in request order. Not yet fitted to the prompt budget. */
  files: Pending[];
  /** Requested paths for which no candidate name exists at the head. */
  missing: string[];
  /** Requested paths whose lookup failed before any candidate name was found. Unknown, not known to be missing. */
  unavailable: string[];
  redacted: string[];
  /** Requested exactly as a file already shown or read. */
  repeated: string[];
  /** `requested -> file` for a request that names a file shown or read under another name. */
  aliased: string[];
  /** Entries that are not plain repository paths. Counted, never echoed: they are model text. */
  invalid: number;
  overLimit: number;
}

export async function resolveRequests(req: EvidenceRequest): Promise<EvidenceResolution> {
  const out = emptyResolution(req.paths.length);
  const readNames = new Set<string>();
  for (const path of req.paths.slice(0, MAX_EVIDENCE_REQUESTS)) {
    if (!isRepoPath(path)) {
      out.invalid += 1;
      continue;
    }
    const names = candidatePaths(path);
    const hit = names.find((name) => req.shown.has(name) || readNames.has(name));
    if (hit === path) out.repeated.push(path);
    else if (hit !== undefined) out.aliased.push(`${path} -> ${hit}`);
    else if (names.some((name) => matchesAny(name, req.redactPaths))) out.redacted.push(path);
    else await readRequest(req.cache, path, names, out, readNames);
  }
  return out;
}

/** Reads the first candidate name that exists. A name whose lookup fails ends the search: the file may exist under it. */
async function readRequest(
  cache: ContextCache,
  path: string,
  names: readonly string[],
  out: EvidenceResolution,
  readNames: Set<string>,
): Promise<void> {
  for (const name of names) {
    const got = await cache.fetch(name);
    if (got.kind === "missing") continue;
    if (got.kind === "unavailable") {
      out.unavailable.push(path);
      return;
    }
    out.files.push({ path: name, content: got.content });
    readNames.add(name);
    if (name !== path) out.aliased.push(`${path} -> ${name}`);
    return;
  }
  out.missing.push(path);
}

/** Notes for the second answer: what was not shown and why, then the rule that answer follows. */
export function evidenceNotes(res: EvidenceResolution): string {
  return [
    listLine("Requested but missing at the PR head", res.missing),
    listLine("Requested but not fetched at the PR head (unknown, not known to be missing)", res.unavailable),
    listLine("Requested but named and not sent (dataPolicy.redactPaths)", res.redacted),
    listLine("Requested but already shown or repeated", res.repeated),
    listLine("Requested under another name (the file after the arrow)", res.aliased),
    res.invalid > 0 ? `Requested entries that are not repository paths: ${res.invalid}` : "",
    res.overLimit > 0 ? `Requests beyond the limit of ${MAX_EVIDENCE_REQUESTS}, not read: ${res.overLimit}` : "",
    'This is the final answer for this candidate: return "requests": [].',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

function listLine(title: string, items: readonly string[]): string {
  return items.length > 0 ? noteLine(title, items) : "";
}

function emptyResolution(requested: number): EvidenceResolution {
  return {
    files: [],
    missing: [],
    unavailable: [],
    redacted: [],
    repeated: [],
    aliased: [],
    invalid: 0,
    overLimit: Math.max(0, requested - MAX_EVIDENCE_REQUESTS),
  };
}
