/**
 * Deterministic scan evidence collection.
 *
 * The scan orchestrator consumes an EvidenceBundle; this module builds one
 * by executing ONLY the manifest's explicitly configured toolchain commands
 * (install, then verify[], then lint) in the checked-out workspace:
 *
 *   - shell-free argv execution (no pipes, no interpolation, no shell)
 *   - a per-command timeout (toolchain.commandTimeoutMs)
 *   - a minimal environment: PATH/HOME/TMPDIR + CI=true plus variables the
 *     manifest explicitly allowlists in toolchain.passEnv — GitHub and
 *     Ollama secrets are never inherited implicitly
 *   - redacted, tail-capped output in the evidence record (failures surface
 *     at the end of a log, so the tail is what matters)
 *   - findings derived deterministically from non-zero exits through the
 *     same failure-carrier extraction the fix pipeline uses
 *
 * A green pipeline produces zero findings and the scan skips (nothing to
 * report); a red pipeline produces one bounded finding per failing command.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { extractErrorLines } from "./evidence.js";
import { sha256 } from "./fingerprint.js";
import { redactSecrets } from "./glob.js";
import type { CommandResult, EvidenceBundle, Finding, FindingSource, ProjectProfile } from "./types.js";

const execFileAsync = promisify(execFile);

/** Bound the number of verify commands so a manifest cannot stall CI. */
export const MAX_VERIFY_COMMANDS = 8;
const OUTPUT_TAIL_CHARS = 4_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Split a manifest command line into argv without a shell. Double and
 * single quotes group a token; unbalanced quotes are refused (null) rather
 * than guessed at — a command that cannot be executed deterministically is
 * recorded as a failed command, never silently reinterpreted.
 */
export function splitCommandLine(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const argv: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i] as string;
    if (quote !== null) {
      if (c === quote) quote = null;
      else current += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      hasToken = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (hasToken || current) argv.push(current);
      current = "";
      hasToken = false;
      continue;
    }
    current += c;
    hasToken = true;
  }
  if (quote !== null) return null;
  if (hasToken || current) argv.push(current);
  if (argv.length === 0) return null;
  return argv.every((a) => a.length > 0) ? argv : null;
}

/**
 * Minimal child environment: PATH/HOME/TMPDIR + CI=true, plus exactly the
 * variables the manifest allowlists. Nothing else from the runner (tokens,
 * secrets, workflow inputs) reaches a scan command.
 */
export function buildScanEnv(source: NodeJS.ProcessEnv, passEnv: readonly string[]): NodeJS.ProcessEnv {
  const env: Record<string, string> = { CI: "true" };
  for (const name of ["PATH", "HOME", "TMPDIR"]) {
    const value = source[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  for (const name of passEnv) {
    const value = source[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  return env;
}

/** Which deterministic collector a command belongs to, for the finding's source. */
export function classifyFindingSource(command: string): FindingSource {
  const c = command.toLowerCase();
  if (/\btest(?:s|ing)?\b/.test(c)) return "test";
  if (/\blint\b/.test(c)) return "lint";
  if (/\btypecheck\b|\btsc\b/.test(c)) return "typecheck";
  if (/\bbuild\b/.test(c)) return "ci";
  return "ci";
}

function severityOf(source: FindingSource, exitCode: number | null): Finding["severity"] {
  if (exitCode === null) return "major"; // timeout or spawn failure
  if (source === "lint") return "minor";
  return "major";
}

/** Keep the tail of a captured output, redacted, for the evidence record. */
function tailRedacted(text: string): string {
  const clean = redactSecrets(text);
  return clean.length <= OUTPUT_TAIL_CHARS ? clean : clean.slice(-OUTPUT_TAIL_CHARS);
}

/**
 * Derive bounded findings from command results: one finding per failing
 * command, fingerprinted on the repo + command + exit + first error carrier
 * so repeated runs of an unresolved failure keep the same identity.
 */
export function findingsFromCommandResults(repo: string, results: readonly CommandResult[]): Finding[] {
  const out: Finding[] = [];
  for (const [index, r] of results.entries()) {
    if (r.exitCode === 0) continue;
    const source = classifyFindingSource(r.command);
    const carriers = extractErrorLines(r.output ?? "");
    // The command line itself is model-facing text here — redact it like any
    // other evidence (a token could have been passed as an argument).
    const command = redactSecrets(r.command);
    const exitNote =
      r.exitCode === null
        ? "exited without a code (timed out or could not be spawned)"
        : `exited ${r.exitCode}`;
    const lines = [`${command} ${exitNote}`, ...carriers.slice(0, 5)];
    out.push({
      id: `cmd-${index}`,
      source,
      severity: severityOf(source, r.exitCode),
      fingerprint: sha256(`${repo}|${r.command}|${r.exitCode}|${carriers[0] ?? exitNote}`),
      evidenceRefs: [`command:${index}`],
      message: lines.join("\n").slice(0, 2_000),
    });
  }
  return out;
}

interface RunOutcome {
  exitCode: number | null;
  output: string;
}

async function runCommand(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<RunOutcome> {
  try {
    const { stdout, stderr } = await execFileAsync(argv[0] as string, argv.slice(1), {
      cwd,
      env,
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

function invalidResult(command: string, reason: string): CommandResult {
  return { command, exitCode: null, output: reason };
}

export interface CollectScanEvidenceInput {
  repo: string;
  sha: string;
  profile: ProjectProfile;
  cwd: string;
  timeoutMs: number;
  passEnv: readonly string[];
  /** Environment to draw PATH/HOME and passEnv values from (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Run the configured toolchain commands and return the evidence bundle for
 * the scan orchestrator. Install runs first; a failed install skips verify
 * and lint (they would restate the same failure), and is itself a finding.
 */
export async function collectScanEvidence(input: CollectScanEvidenceInput): Promise<EvidenceBundle> {
  const env = buildScanEnv(input.env ?? process.env, input.passEnv);
  const commands: CommandResult[] = [];
  const cmds = input.profile.commands;
  const verify = (cmds.verify ?? []).slice(0, MAX_VERIFY_COMMANDS);

  let installOk = true;
  if (cmds.install) {
    const argv = splitCommandLine(cmds.install);
    if (!argv) {
      commands.push(invalidResult(cmds.install, "invalid command line (unbalanced quotes or empty argv)"));
      installOk = false;
    } else {
      const r = await runCommand(argv, input.cwd, env, input.timeoutMs);
      commands.push({ command: cmds.install, exitCode: r.exitCode, output: r.output });
      installOk = r.exitCode === 0;
    }
  }

  if (installOk) {
    for (const command of verify) {
      const argv = splitCommandLine(command);
      if (!argv) {
        commands.push(invalidResult(command, "invalid command line (unbalanced quotes or empty argv)"));
        continue;
      }
      const r = await runCommand(argv, input.cwd, env, input.timeoutMs);
      commands.push({ command, exitCode: r.exitCode, output: r.output });
    }
    if (cmds.lint) {
      const argv = splitCommandLine(cmds.lint);
      if (!argv) {
        commands.push(invalidResult(cmds.lint, "invalid command line (unbalanced quotes or empty argv)"));
      } else {
        const r = await runCommand(argv, input.cwd, env, input.timeoutMs);
        commands.push({ command: cmds.lint, exitCode: r.exitCode, output: r.output });
      }
    }
  }

  return {
    repo: input.repo,
    sha: input.sha,
    profile: input.profile,
    commands,
    reports: {},
    metrics: {},
    findings: findingsFromCommandResults(input.repo, commands),
  };
}
