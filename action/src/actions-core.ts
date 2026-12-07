/**
 * Minimal replacements for @actions/core functions.
 *
 * The Action is intentionally dependency-free beyond the agent packages:
 * these are the two functions actually used (setFailed, setOutput, info),
 * implemented against the runner protocol so the bundle carries no
 * additional supply-chain surface.
 */

import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

/**
 * Marks the step failed. The annotation alone does not fail a step: the runner fails it on a non-zero
 * exit code, so the code is set here, as @actions/core does. Without it every refusal exits 0 and the
 * job reports success.
 */
export function setFailed(message: string): void {
  process.exitCode = 1;
  issueCommand("error", {}, message);
}

/**
 * Reads an action input the way the runner exports it: spaces become underscores, the name is
 * upper-cased, and hyphens are kept, so `pr-number` is read from INPUT_PR-NUMBER. Mapping hyphens to
 * underscores reads a variable the runner never sets.
 */
export function getInput(name: string, fallback = ""): string {
  const value = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "";
  return value === "" ? fallback : value;
}

export function info(message: string): void {
  process.stdout.write(`${message}\n`);
}

/**
 * Writes a step output to the runner's output file. The `::set-output` command is deprecated and GitHub
 * has announced it will be disabled, so it is not used. A random delimiter keeps multi-line values
 * (the verdict reason) intact. Outside a runner there is no output file and the value is dropped.
 */
export function setOutput(name: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const delimiter = `ghadelim_${randomUUID()}`;
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

function issueCommand(command: string, properties: Record<string, string>, message: string): void {
  const parts: string[] = [command];
  for (const [k, v] of Object.entries(properties)) {
    if (v) parts.push(`${k}=${escape(v)}`);
  }
  const cmd = `::${parts.join(" ")}::${escapeData(message)}`;
  process.stdout.write(`${cmd}\n`);
}

function escape(s: string): string {
  return s
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C");
}

function escapeData(s: string): string {
  return s
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}
