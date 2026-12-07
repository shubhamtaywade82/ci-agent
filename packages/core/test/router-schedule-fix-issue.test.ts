// The action's fix-issue entrypoint runs under a schedule event. Its explicit mode must select the repair;
// without an explicit mode a schedule keeps its scan default.
import { describe, expect, it } from "vitest";
import { route } from "../src/router.js";

describe("route: scheduled fix-issue", () => {
  it("routes an explicit fix-issue under a schedule event to fix-issue, not scan", () => {
    const decision = route({ eventName: "schedule", selectedMode: "fix-issue", repo: "owner/repo", defaultBranch: "main" });
    expect(decision).toEqual({
      task: { mode: "fix-issue", repo: "owner/repo", sha: "main", isFork: false },
      via: "schedule → fix-issue",
    });
  });

  it("keeps the scan default for a schedule without an explicit mode", () => {
    const decision = route({ eventName: "schedule", repo: "owner/repo", defaultBranch: "main" });
    expect(decision).toEqual({
      task: { mode: "scan", repo: "owner/repo", sha: "main", isFork: false },
      via: "schedule → scan",
    });
  });
});
