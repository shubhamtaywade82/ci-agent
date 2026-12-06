// An explicit review request routes to its PR whatever event started the run (the kit's CI-triggered
// review runs under workflow_run, which carries no PR). Without an explicit request the event branches apply.
import { describe, expect, it } from "vitest";
import { route } from "../src/router.js";

const pr = (fullName: string) => ({
  number: 170,
  draft: false,
  head: { ref: "feature", sha: "374e4086df64a70dd6603264cabd9b7fe5740402", repo: { full_name: fullName } },
  base: { ref: "main", repo: { full_name: "owner/repo" } },
});

describe("route: explicit review", () => {
  it("routes a review of its PR when the event is workflow_run", () => {
    const decision = route({ eventName: "workflow_run", pr: pr("owner/repo"), selectedMode: "review", repo: "owner/repo", defaultBranch: "main" });
    expect(decision).toMatchObject({
      task: { mode: "review", prNumber: 170, sha: "374e4086df64a70dd6603264cabd9b7fe5740402", isFork: false, headRepoFullName: "owner/repo" },
    });
  });

  it("marks a fork head as a fork", () => {
    const decision = route({ eventName: "workflow_run", pr: pr("someone/fork"), selectedMode: "review", repo: "owner/repo", defaultBranch: "main" });
    expect(decision).toMatchObject({ task: { mode: "review", isFork: true } });
  });

  it("still skips a workflow_run without an explicit review request", () => {
    const decision = route({ eventName: "workflow_run", repo: "owner/repo", defaultBranch: "main" });
    expect(decision).toEqual({ skip: "reason", reason: "workflow_run event without run payload" });
  });
});
