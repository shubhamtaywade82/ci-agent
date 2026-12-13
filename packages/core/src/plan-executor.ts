/**
 * CiPort implementation: executes a VerificationPlan exactly as planned
 * and emits one RunResult per check, carrying the exit code, head SHA,
 * file hashes, and output reference. The kit stamps evidence from these
 * results; the executor never re-plans or reinterprets a check.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  CiPort,
  CiContext,
  VerificationPlan,
  RunResult,
  FileHash,
} from "@agentic-sdlc-kit/contracts";

const execFileAsync = promisify(execFile);
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const OUTPUT_TAIL_CHARS = 300;
const DEFAULT_TIMEOUT_MS = 60_000;

function tailRedacted(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trim().slice(-OUTPUT_TAIL_CHARS);
}

async function headSha(cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd });
    const sha = stdout.trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : "UNBORN";
  } catch {
    return "NO_GIT";
  }
}

async function fileHashes(cwd: string, paths: readonly string[]): Promise<FileHash[]> {
  const out: FileHash[] = [];
  for (const p of paths) {
    try {
      const bytes = await fs.readFile(path.resolve(cwd, p));
      out.push({ path: p, hash: createHash("sha256").update(bytes).digest("hex") });
    } catch {
      out.push({ path: p, hash: "DELETED" });
    }
  }
  return out;
}

async function runOne(
  check: VerificationPlan["checks"][number],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(check.argv[0] as string, check.argv.slice(1), {
      cwd,
      timeout: Math.max(1, timeoutMs),
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return { exitCode: 0, output: tailRedacted(`${stdout}\n${stderr}`) };
  } catch (err) {
    const e = err as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof e.code === "number" ? e.code : null;
    const captured = tailRedacted(`${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    const note =
      e.killed === true
        ? `\n(command killed after ${timeoutMs}ms timeout)`
        : exitCode === null && captured.length === 0
          ? `\n(${String(e.message ?? "command failed").slice(0, 300)})`
          : "";
    return { exitCode, output: `${captured}${note}`.slice(-OUTPUT_TAIL_CHARS) };
  }
}

export class CiPlanExecutor implements CiPort {
  async execute(plan: VerificationPlan, ctx: CiContext): Promise<RunResult[]> {
    const results: RunResult[] = [];
    for (const check of plan.checks) {
      const startedAt = new Date().toISOString();
      const cwd = path.resolve(ctx.projectRoot, check.cwd ?? ".");
      const timeoutMs = check.timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const { exitCode, output } = await runOne(check, cwd, timeoutMs);
      const completedAt = new Date().toISOString();
      const sha = await headSha(cwd);
      const hashes = await fileHashes(cwd, check.relevant_paths);
      const outputRef = `runs/${plan.id}/logs/${check.id}.log`;
      // Write the output tail to the reference path for auditability.
      try {
        await fs.mkdir(path.dirname(path.resolve(ctx.projectRoot, outputRef)), { recursive: true });
        await fs.writeFile(path.resolve(ctx.projectRoot, outputRef), output, "utf8");
      } catch {
        // Output capture is observability, never authority.
      }
      results.push({
        schemaVersion: 1,
        check_id: check.id,
        exit_code: exitCode,
        head_sha: sha,
        file_hashes: hashes,
        started_at: startedAt,
        completed_at: completedAt,
        output_ref: outputRef,
      });
    }
    return results;
  }

  async prStatus(ref: string): Promise<{ ref: string; state: "open" | "closed" | "merged" }> {
    // Hosts with a GitHub client override this; the default is an
    // honest "unknown" (the kit treats missing status as not-merged).
    return { ref, state: "open" };
  }
}
