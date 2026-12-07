// packages/cli/test/model-env.test.ts
import { describe, it, expect } from "vitest";
import { resolveModel } from "../src/model-env.js";
import { doctor } from "../src/doctor.js";

describe("resolveModel", () => {
  it("uses the per-mode variable when it is set", () => {
    expect(resolveModel({ OLLAMA_MODEL_REVIEW: "rev", OLLAMA_MODEL: "def" }, "OLLAMA_MODEL", "review")).toBe("rev");
  });

  it("falls back to the default variable when the per-mode variable is unset or empty", () => {
    expect(resolveModel({ OLLAMA_MODEL: "def" }, "OLLAMA_MODEL", "review")).toBe("def");
    expect(resolveModel({ OLLAMA_MODEL_REVIEW: "", OLLAMA_MODEL: "def" }, "OLLAMA_MODEL", "review")).toBe("def");
  });

  it("maps fix-issue onto the fix variable and scan onto the scan variable", () => {
    const env = { OLLAMA_MODEL_FIX: "fix", OLLAMA_MODEL_SCAN: "scan" };
    expect(resolveModel(env, "OLLAMA_MODEL", "fix-issue")).toBe("fix");
    expect(resolveModel(env, "OLLAMA_MODEL", "scan")).toBe("scan");
  });

  it("uses the default variable for a mode with no per-mode variable", () => {
    expect(resolveModel({ OLLAMA_MODEL_REVIEW: "rev", OLLAMA_MODEL: "def" }, "OLLAMA_MODEL", "triage")).toBe("def");
  });

  it("returns the empty string when nothing is set", () => {
    expect(resolveModel({}, "OLLAMA_MODEL", "review")).toBe("");
  });
});

describe("doctor — model tag", () => {
  it("passes when only the per-mode review variable is set", async () => {
    const checks = await doctor({ OLLAMA_MODEL_REVIEW: "beam", GH_TOKEN: "t" }, { probe: false });
    expect(checks.find((c) => c.id === "ollama-model")?.status).toBe("pass");
  });

  it("fails with the variable names in the message when neither is set", async () => {
    const checks = await doctor({ GH_TOKEN: "t" }, { probe: false });
    const check = checks.find((c) => c.id === "ollama-model");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("OLLAMA_MODEL_REVIEW");
  });
});
