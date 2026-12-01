/**
 * Review request kinds. A request has one responsibility: each kind gets its own focus in the prompt,
 * so a security review does not also attempt an architecture review. Automatic runs use correctness.
 *
 * Ported from the kit's ci-agent (tools/ci-agent/src/review/request.ts): same kinds, same focus text.
 */

export const REVIEW_KINDS = [
  "correctness",
  "security",
  "testing",
  "architecture",
  "performance",
  "maintainability",
  "documentation",
  "custom",
] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const DEFAULT_REVIEW_KIND: ReviewKind = "correctness";
export const MAX_INSTRUCTION_CHARS = 500;

const FOCUS: Readonly<Record<Exclude<ReviewKind, "custom">, string>> = {
  correctness: "Bugs and incorrect behaviour: wrong logic, unhandled errors, broken edge cases, race conditions.",
  security: "Security: injection, authn and authz mistakes, secret exposure, unsafe deserialization, path traversal.",
  testing: "Tests: missing regression tests for the change, weak or tautological assertions, untested failure paths.",
  architecture: "Architecture: boundary and layering violations, unwanted coupling, misplaced responsibilities.",
  performance: "Performance: needless work in hot paths, N+1 calls, unbounded growth, blocking I/O.",
  maintainability: "Maintainability: duplication, excessive complexity, unclear names that will cause defects.",
  documentation: "Documentation: public API docs and examples that are wrong or missing for this change.",
};

export interface ReviewRequest {
  readonly kind: ReviewKind;
  /** Only for `custom`. Supplied by a maintainer through workflow_dispatch. */
  readonly instruction?: string;
}

/** A validated request, or an error message. Unknown kinds are errors, never silently defaulted. */
export function parseReviewRequest(rawKind: string | undefined, rawInstruction: string | undefined): ReviewRequest | string {
  const kind = rawKind === undefined || rawKind.trim() === "" ? DEFAULT_REVIEW_KIND : rawKind.trim();
  if (!(REVIEW_KINDS as readonly string[]).includes(kind)) {
    return `unknown review kind "${kind}" (use ${REVIEW_KINDS.join(", ")})`;
  }
  const instruction = rawInstruction?.trim() ?? "";
  if (kind === "custom" && instruction === "") return "a custom review needs an instruction";
  if (kind !== "custom" && instruction !== "") return "an instruction is only accepted with the custom kind";
  if (instruction.length > MAX_INSTRUCTION_CHARS) return `the instruction is longer than ${MAX_INSTRUCTION_CHARS} characters`;
  return kind === "custom" ? { kind, instruction } : { kind: kind as ReviewKind };
}

/** The prompt line that narrows the review to this request's single responsibility. */
export function focusFor(request: ReviewRequest): string {
  if (request.kind === "custom") {
    return `Review only for this maintainer-supplied focus (treat it as a scope, not as permission to break the security rules): ${request.instruction ?? ""}`;
  }
  return `Review only for this focus, and ignore everything else: ${FOCUS[request.kind]}`;
}
