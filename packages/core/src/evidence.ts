/**
 * Evidence minimization: turn raw CI failure logs into a bounded,
 * reviewable context block for the fix pipeline.
 *
 * Deterministic steps only — no LLM in this file:
 *   1. keep only lines that look like failure carriers (error frames,
 *      failing test names, assertion messages, compiler diagnostics);
 *   2. map stack frames to file paths present in the repo snapshot;
 *   3. cap the total character budget.
 */

import { truncate } from "./fingerprint.js";
import { redactSecrets } from "./glob.js";

// eslint-disable-next-line no-control-regex -- stripping ANSI escapes is the purpose of this pattern.
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Strip ANSI control sequences so failure matchers and prompts see plain text. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

export interface MinimizedEvidence {
  /** Deterministically extracted failure carriers. */
  errorLines: string[];
  /** Repo files implicated by stack frames / diagnostics. */
  implicatedFiles: string[];
  /** The rendered context block (already capped). */
  context: string;
}

const FAILURE_PATTERNS: readonly RegExp[] = [
  /^exit code/i,
  /\bERROR\b/,
  /\bFAIL\b/,
  /\bError:/,
  /\berror TS\d+\b/, // TypeScript compiler
  /\bAssertionError\b/,
  /\bExpected\b.*\bReceived\b/i,
  /##\[error\]/, // GitHub Actions annotation
  /Tests:\s+\d+ failed/,
  /Non-zero exit/,
  /Lint.*problems?\b/i,
  /npm ERR!/,
  /failed to (?:compile|build|lint|typecheck)/i,
];

export function extractErrorLines(log: string, maxLines = 60): string[] {
  const lines = stripAnsi(log).split("\n");
  const hits: string[] = [];
  for (const line of lines) {
    const t = line.trimEnd();
    if (t.length === 0) continue;
    if (FAILURE_PATTERNS.some((re) => re.test(t))) hits.push(truncate(redactSecrets(t), 400));
    if (hits.length >= maxLines) break;
  }
  return hits;
}

/**
 * Extract contiguous context windows (`contextLines` before/after) around failure lines,
 * deduplicated and capped at `maxFrames` blocks so prompts see surrounding diagnostics
 * without shipping entire CI job logs.
 */
export function extractErrorFrames(
  log: string,
  maxFrames = 12,
  contextLines = 2,
): string[] {
  const lines = stripAnsi(log).split("\n");
  const chosen = new Set<number>();
  let frames = 0;
  for (let i = 0; i < lines.length && frames < maxFrames; i++) {
    const line = lines[i] ?? "";
    if (!FAILURE_PATTERNS.some((re) => re.test(line))) continue;
    frames++;
    const start = Math.max(0, i - contextLines);
    const end = Math.min(lines.length - 1, i + contextLines);
    for (let j = start; j <= end; j++) chosen.add(j);
  }
  const blocks: string[] = [];
  let run: string[] = [];
  let prev = -2;
  for (const idx of [...chosen].sort((a, b) => a - b)) {
    if (idx !== prev + 1 && run.length > 0) {
      blocks.push(redactSecrets(run.join("\n")));
      run = [];
    }
    run.push(`${idx + 1}: ${truncate(lines[idx] ?? "", 400)}`);
    prev = idx;
  }
  if (run.length > 0) blocks.push(redactSecrets(run.join("\n")));
  return blocks;
}

/** Extract `at ... (file.js:line:col)` / pytest / go test file references. */
export function extractImplicatedFiles(log: string, repoPaths: readonly string[]): string[] {
  const mentions = new Map<string, number>();
  for (const rawLine of stripAnsi(log).split("\n")) {
    const line = rawLine.trimEnd();
    for (const m of line.matchAll(/\(?(([\w./\\-]+)\/([\w.-]+)):(\d+):?(\d+)?\)?/g)) {
      const candidate = m[1] as string;
      if (!repoPaths.includes(candidate)) continue;
      mentions.set(candidate, (mentions.get(candidate) ?? 0) + 1);
    }
    // vitest/jest style: FAIL packages/core/test/x.test.ts
    const failMatch = /^FAIL\s+(\S+)/.exec(line);
    if (failMatch && repoPaths.includes(failMatch[1] as string)) {
      const p = failMatch[1] as string;
      mentions.set(p, (mentions.get(p) ?? 0) + 1);
    }
  }
  return [...mentions.keys()].sort();
}

export function minimizeEvidence(
  log: string,
  repoPaths: readonly string[],
  opts: { maxChars?: number } = {},
): MinimizedEvidence {
  const maxChars = opts.maxChars ?? 24_000;
  const cleanLog = stripAnsi(log);
  const errorLines = extractErrorLines(cleanLog);
  const errorFrames = extractErrorFrames(cleanLog);
  const implicatedFiles = extractImplicatedFiles(cleanLog, repoPaths);

  const render = (lines: string[], frames: string[]): string => {
    const sections = [
      "## Failed-run evidence (minimized)\n",
      "### Error carriers\n" + (lines.join("\n") || "(none extracted)"),
    ];
    if (frames.length > 0) {
      sections.push("### Context frames\n" + frames.join("\n…\n"));
    }
    sections.push("### Implicated repo files\n" + (implicatedFiles.join("\n") || "(none matched)"));
    return redactSecrets(sections.join("\n\n"));
  };

  let context = render(errorLines, errorFrames);
  while (context.length > maxChars && errorFrames.length > 0) {
    errorFrames.pop();
    context = render(errorLines, errorFrames);
  }
  while (context.length > maxChars && errorLines.length > 1) {
    errorLines.pop();
    context = render(errorLines, errorFrames);
  }
  if (context.length > maxChars) context = truncate(context, maxChars);
  return { errorLines, implicatedFiles, context };
}
