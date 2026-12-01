/**
 * The manifest settings and router modes added by the port: the review's findings and gate, the reported-issue
 * repair (draft PRs only), and the schedule and dispatch selection of the repair mode.
 */
import { describe, expect, it } from "vitest";
import { parseManifest, route, DEFAULT_MANIFEST } from "../src/index.js";

describe("manifest: review findings, gate and issue repair", () => {
  it("parses the new review and repair settings", () => {
    const m = parseManifest({
      version: 1,
      modes: {
        review: {
          findingIssues: { enabled: true, cap: 2, label: "defect" },
          gate: { skipLabel: "skip-review", selfChecks: ["ai"], maxChangedLines: 500, waitSeconds: 60 },
        },
        issueRepair: { enabled: true, maxAttempts: 3, excludedLabels: ["wontfix"] },
      },
    });
    expect(m.modes.review.findingIssues).toEqual({ enabled: true, cap: 2, label: "defect" });
    expect(m.modes.review.gate).toEqual({ skipLabel: "skip-review", selfChecks: ["ai"], maxChangedLines: 500, waitSeconds: 60 });
    expect(m.modes.issueRepair).toMatchObject({ enabled: true, maxAttempts: 3, excludedLabels: ["wontfix"], autonomy: "draft-pr" });
  });

  it("keeps the repair off and the filing off until a repository opts in", () => {
    expect(DEFAULT_MANIFEST.modes.issueRepair.enabled).toBe(false);
    expect(DEFAULT_MANIFEST.modes.review.findingIssues.enabled).toBe(false);
  });

  it("rejects any repair autonomy other than draft-pr, because repairs are never committed directly", () => {
    expect(() => parseManifest({ version: 1, modes: { issueRepair: { autonomy: "issue" } } })).toThrow(
      /modes.issueRepair.autonomy must be draft-pr/,
    );
    expect(() => parseManifest({ version: 1, modes: { issueRepair: { autonomy: "comment" } } })).toThrow(
      /draft-pr/,
    );
  });

  it("rejects malformed gate and filing values rather than defaulting them", () => {
    expect(() => parseManifest({ version: 1, modes: { review: { gate: { waitSeconds: -1 } } } })).toThrow(
      /waitSeconds must be a non-negative integer/,
    );
    expect(() => parseManifest({ version: 1, modes: { review: { findingIssues: { cap: 0 } } } })).toThrow(
      /findingIssues.cap must be a positive integer/,
    );
    expect(() => parseManifest({ version: 1, modes: { issueRepair: { excludedLabels: "wontfix" } } })).toThrow(
      /excludedLabels must be a string array/,
    );
  });
});

describe("router: the repair mode", () => {
  const base = { repo: "acme/widget", defaultBranch: "main" };

  it("a schedule that selects issue-repair runs the repair, and a plain schedule still scans", () => {
    const repair = route({ ...base, eventName: "schedule", selectedMode: "issue-repair" });
    expect("task" in repair && repair.task.mode).toBe("issue-repair");
    const scan = route({ ...base, eventName: "schedule" });
    expect("task" in scan && scan.task.mode).toBe("scan");
  });

  it("a dispatch may select issue-repair", () => {
    const d = route({ ...base, eventName: "workflow_dispatch", selectedMode: "issue-repair" });
    expect("task" in d && d.task.mode).toBe("issue-repair");
  });

  it("an unknown dispatch mode is still refused", () => {
    const d = route({ ...base, eventName: "workflow_dispatch", selectedMode: "delete-everything" });
    expect("skip" in d).toBe(true);
  });
});
