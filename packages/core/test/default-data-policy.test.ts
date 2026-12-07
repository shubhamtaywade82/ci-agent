import { describe, it, expect } from "vitest";
import { DEFAULT_MANIFEST } from "../src/manifest.js";
import { evaluatePolicy } from "../src/policy.js";

const task = { mode: "fix" as const, repo: "acme/widget", runId: "42", sha: "abc", isFork: false };

describe("default data policy", () => {
  it("does not share source with a cloud LLM unless the repository owner opts in", () => {
    expect(DEFAULT_MANIFEST.dataPolicy.sendSourceToCloud).toBe(false);
  });

  it("rejects cloud consultation under the default manifest even when the fix mode is enabled", () => {
    const manifest = {
      ...DEFAULT_MANIFEST,
      modes: { ...DEFAULT_MANIFEST.modes, fix: { ...DEFAULT_MANIFEST.modes.fix, enabled: true } },
    };
    const decision = evaluatePolicy(manifest, { action: "draft-fix-pr", task });
    expect(decision.action).toBe("reject");
    expect(decision.reasons.join()).toContain("sendSourceToCloud");
  });
});
