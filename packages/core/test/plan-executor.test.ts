// packages/core/test/plan-executor.test.ts
//
// CiPort: the plan produced by the kit is the plan executed verbatim.
// Every check runs its argv in its cwd, carries its exit code, head SHA,
// file hashes, and an output reference. The executor never re-plans.

import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CiPlanExecutor } from "../src/plan-executor.js";

function tempRepo(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ci-port-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("CiPlanExecutor", () => {
  it("executes every check and stamps each result with head SHA and file hashes", async () => {
    const { dir, cleanup } = tempRepo();
    try {
      writeFileSync(join(dir, "a.txt"), "hello");
      const plan = {
        schemaVersion: 1 as const,
        id: "VP-001",
        taskId: "TASK-001",
        checks: [
          { id: "echo", argv: ["node", "-e", "console.log('ok')"], cwd: ".", relevant_paths: ["a.txt"], required: true, timeout_ms: 5000 },
        ],
      };
      const executor = new CiPlanExecutor();
      const results = await executor.execute(plan as never, { projectRoot: dir, headRef: "HEAD" });
      expect(results).toHaveLength(1);
      expect(results[0]?.check_id).toBe("echo");
      expect(results[0]?.exit_code).toBe(0);
      expect(results[0]?.head_sha).toBeTruthy();
      expect(results[0]?.file_hashes).toEqual([{ path: "a.txt", hash: expect.any(String) }]);
      expect(results[0]?.output_ref).toContain("VP-001");
      expect(results[0]?.started_at).toBeTruthy();
      expect(results[0]?.completed_at).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("records a non-zero exit code without throwing", async () => {
    const { dir, cleanup } = tempRepo();
    try {
      const plan = {
        schemaVersion: 1 as const,
        id: "VP-002",
        taskId: "TASK-001",
        checks: [{ id: "fail", argv: ["node", "-e", "process.exit(7)"], cwd: ".", relevant_paths: [], required: true, timeout_ms: 5000 }],
      };
      const executor = new CiPlanExecutor();
      const results = await executor.execute(plan as never, { projectRoot: dir, headRef: "HEAD" });
      expect(results[0]?.exit_code).toBe(7);
    } finally {
      cleanup();
    }
  });

  it("marks a missing relevant file as DELETED", async () => {
    const { dir, cleanup } = tempRepo();
    try {
      const plan = {
        schemaVersion: 1 as const,
        id: "VP-003",
        taskId: "TASK-001",
        checks: [{ id: "x", argv: ["node", "-e", "process.exit(0)"], cwd: ".", relevant_paths: ["gone.txt"], required: true, timeout_ms: 5000 }],
      };
      const executor = new CiPlanExecutor();
      const results = await executor.execute(plan as never, { projectRoot: dir, headRef: "HEAD" });
      expect(results[0]?.file_hashes).toEqual([{ path: "gone.txt", hash: "DELETED" }]);
    } finally {
      cleanup();
    }
  });

  it("returns one result per check in plan order", async () => {
    const { dir, cleanup } = tempRepo();
    try {
      const plan = {
        schemaVersion: 1 as const,
        id: "VP-004",
        taskId: "TASK-001",
        checks: [
          { id: "first", argv: ["node", "-e", "process.exit(0)"], cwd: ".", relevant_paths: [], required: true, timeout_ms: 5000 },
          { id: "second", argv: ["node", "-e", "process.exit(0)"], cwd: ".", relevant_paths: [], required: true, timeout_ms: 5000 },
        ],
      };
      const executor = new CiPlanExecutor();
      const results = await executor.execute(plan as never, { projectRoot: dir, headRef: "HEAD" });
      expect(results.map((r) => r.check_id)).toEqual(["first", "second"]);
    } finally {
      cleanup();
    }
  });
});
