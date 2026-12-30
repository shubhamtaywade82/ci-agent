/**
 * Provider-availability failures that are not repository or model failures.
 *
 * An authentication, billing, or account-quota rejection says nothing about the
 * PR or the model's output. The advisory pipeline treats these as an explicit
 * skip (exit 0 + notice), while schema, parse, and policy failures remain
 * fail-closed. Provider adapters map transport errors into this type; the
 * classifier also recognizes equivalent status/code/message shapes so wrapped
 * SDK errors stay classifiable without coupling core to an SDK.
 */

export type LlmUnavailableKind = "auth" | "billing" | "quota";

export interface LlmUnavailableOptions {
  kind: LlmUnavailableKind;
  status?: number;
  cause?: unknown;
}

export class LlmUnavailableError extends Error {
  readonly kind: LlmUnavailableKind;
  readonly status?: number;

  constructor(message: string, options: LlmUnavailableOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmUnavailableError";
    this.kind = options.kind;
    if (options.status !== undefined) this.status = options.status;
  }
}

const BILLING_MESSAGE = /subscription payment is past due|payment (?:is )?past due|update your payment method/i;
const QUOTA_MESSAGE = /\bquota exceeded\b/i;
const AUTH_CODES = new Set(["auth_error", "unauthorized", "forbidden"]);
const BILLING_CODES = new Set(["payment_required"]);
const QUOTA_CODES = new Set(["quota_exceeded"]);

/**
 * Return a typed unavailable error when `err` is an authentication, billing,
 * or quota rejection. Returns undefined for everything else, leaving the
 * caller's fail-closed handling unchanged.
 */
export function classifyLlmUnavailable(err: unknown): LlmUnavailableError | undefined {
  if (err instanceof LlmUnavailableError) return err;
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof e.status === "number" ? e.status : undefined;
  const code = typeof e.code === "string" ? e.code.toLowerCase() : undefined;
  const message = typeof e.message === "string" ? e.message : String(err);

  let kind: LlmUnavailableKind | undefined;
  if (status === 402 || (code !== undefined && BILLING_CODES.has(code)) || BILLING_MESSAGE.test(message)) {
    kind = "billing";
  } else if (status === 401 || status === 403 || (code !== undefined && AUTH_CODES.has(code))) {
    kind = "auth";
  } else if ((code !== undefined && QUOTA_CODES.has(code)) || QUOTA_MESSAGE.test(message)) {
    kind = "quota";
  }
  if (kind === undefined) return undefined;
  return new LlmUnavailableError(message, {
    kind,
    ...(status !== undefined ? { status } : {}),
    cause: err,
  });
}

export function isLlmUnavailable(err: unknown): err is LlmUnavailableError {
  return classifyLlmUnavailable(err) !== undefined;
}
