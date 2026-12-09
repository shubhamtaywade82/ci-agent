#!/usr/bin/env node
/**
 * ci-agent — CLI entrypoint.
 *
 * Usage:
 *   ci-agent init    [--stdout] [--force] [--config <path>]   generate a conservative policy manifest
 *   ci-agent validate [--config <path>]                        validate the policy manifest, fail-closed
 *   ci-agent doctor  [--probe]                                 pre-flight adoption checks (and optional live canary)
 *   ci-agent run      [--config <path>]                        run the agent for the current event
 *   ci-agent artifact-review [--unit <path>] [--rubric <path>]  review one bounded ReviewUnit JSON
 *
 * The exit-code contract is documented in run.ts.
 */

import { run } from "./run.js";
import { doctor, doctorVerdict } from "./doctor.js";
import { initManifest, initGuidance } from "./init.js";
import { validateManifestFile, formatValidate } from "./validate.js";

function flags(rest: string[]): Map<string, string | boolean> {
  const out = new Map<string, string | boolean>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (!arg.startsWith("--")) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out.set(arg.slice(2), next);
      i += 1;
    } else {
      out.set(arg.slice(2), true);
    }
  }
  return out;
}

function flagString(opts: Map<string, string | boolean>, name: string): string | undefined {
  const v = opts.get(name);
  return typeof v === "string" ? v : undefined;
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);

  if (cmd === "init") {
    const opts = flags(rest);
    const stdoutOnly = opts.get("stdout") === true;
    const report = await initManifest({
      configPath: flagString(opts, "config"),
      force: opts.get("force") === true,
      stdout: stdoutOnly,
    });
    if (stdoutOnly && report.ok) {
      process.stdout.write(report.manifestText);
    }
    if (!report.ok) {
      console.error(`::error::${report.reason ?? "init failed"}`);
      return 2;
    }
    if (!stdoutOnly) {
      const where = report.backupPath
        ? "wrote the manifest (previous one backed up to .bak)"
        : report.wrote
          ? "wrote .nemesis/ci-agent.yml"
          : "";
      if (where) console.log(`✓ ${where}`);
    }
    for (const line of initGuidance(report)) console.log(`  ${line}`);
    return 0;
  }

  if (cmd === "validate") {
    const opts = flags(rest);
    const result = await validateManifestFile({ configPath: flagString(opts, "config") });
    for (const line of formatValidate(result)) console.log(line);
    return result.ok ? 0 : 2;
  }

  if (cmd === "doctor") {
    const opts = flags(rest);
    const probe = opts.get("probe") === true;
    const checks = await doctor(process.env, { probe });
    for (const c of checks) {
      const icon = c.status === "pass" ? "✓" : c.status === "warn" ? "!" : "✗";
      console.log(`${icon} [${c.id}] ${c.title}: ${c.detail}`);
    }
    return doctorVerdict(checks) === "pass" ? 0 : 2;
  }

  if (cmd === "run" || cmd === undefined) {
    let configPath: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--config" && rest[i + 1]) configPath = rest[i + 1];
    }
    const result = await run({ configPath });
    return result.exitCode;
  }

  if (cmd === "artifact-review") {
    const opts = flags(rest);
    const result = await run({
      configPath: flagString(opts, "config"),
      env: {
        GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME || "workflow_dispatch",
        ...process.env,
        ...(flagString(opts, "unit") ? { CI_AGENT_REVIEW_UNIT_FILE: flagString(opts, "unit") } : {}),
        ...(flagString(opts, "rubric") ? { CI_AGENT_REVIEW_RUBRIC_FILE: flagString(opts, "rubric") } : {}),
      },
      overrides: {
        payload: JSON.stringify({
          repository: { default_branch: "main", full_name: process.env.GITHUB_REPOSITORY ?? "" },
          inputs: { mode: "artifact-review" },
        }),
      },
    });
    return result.exitCode;
  }

  console.error(`unknown command "${cmd ?? ""}" — use: init | validate | doctor | run | artifact-review`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`::error::${String(err)}`);
    process.exit(1);
  },
);
