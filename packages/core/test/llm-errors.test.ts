import { describe, it, expect } from "vitest";
import { classifyLlmUnavailable, isLlmUnavailable, LlmUnavailableError } from "../src/llm-errors.js";

describe("classifyLlmUnavailable", () => {
  it("classifies HTTP auth rejections", () => {
    expect(classifyLlmUnavailable(Object.assign(new Error("unauthorized"), { status: 401 }))).toMatchObject({
      kind: "auth",
      status: 401,
    });
    expect(classifyLlmUnavailable(Object.assign(new Error("forbidden"), { status: 403 }))).toMatchObject({
      kind: "auth",
      status: 403,
    });
    expect(classifyLlmUnavailable(Object.assign(new Error("bad key"), { code: "auth_error" }))).toMatchObject({
      kind: "auth",
    });
  });

  it("classifies billing and quota rejections", () => {
    expect(classifyLlmUnavailable(Object.assign(new Error("payment required"), { status: 402 }))).toMatchObject({
      kind: "billing",
      status: 402,
    });
    expect(
      classifyLlmUnavailable(new Error("your subscription payment is past due. update your payment method: https://ollama.com/settings/billing")),
    ).toMatchObject({ kind: "billing" });
    expect(classifyLlmUnavailable(Object.assign(new Error("limit"), { code: "quota_exceeded" }))).toMatchObject({
      kind: "quota",
    });
  });

  it("returns a typed LlmUnavailableError and preserves an existing one", () => {
    const original = new LlmUnavailableError("past due", { kind: "billing", status: 402 });
    expect(classifyLlmUnavailable(original)).toBe(original);
    const mapped = classifyLlmUnavailable(Object.assign(new Error("unauthorized"), { status: 401 }));
    expect(mapped).toBeInstanceOf(LlmUnavailableError);
    expect(isLlmUnavailable(mapped)).toBe(true);
  });

  it("does not classify generic, schema, or server errors", () => {
    expect(classifyLlmUnavailable(new Error("schema violation — fail-closed"))).toBeUndefined();
    expect(classifyLlmUnavailable(new Error("unparseable JSON payload"))).toBeUndefined();
    expect(classifyLlmUnavailable(Object.assign(new Error("server error"), { status: 500 }))).toBeUndefined();
    expect(classifyLlmUnavailable(Object.assign(new Error("bad request"), { status: 400 }))).toBeUndefined();
    expect(classifyLlmUnavailable(null)).toBeUndefined();
  });
});
