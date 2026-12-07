/**
 * ci-agent validate — manifest validation, fail-closed (plan section C4, ticket CI-004).
 *
 * Loads `.nemesis/ci-agent.yml` (or a given path), parses it as YAML/JSON and
 * validates it through the same strict `parseManifest` the agent itself uses
 * at runtime. Any parse or validation error exits 2 (configuration error),
 * matching the documented exit-code contract. Environment warnings are
 * advisory: `validate` must pass on a clean checkout with no secrets set.
 */

import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { parseManifest } from "@nemesis-oss/ci-agent-core";
import type { AgentManifest } from "@nemesis-oss/ci-agent-core";
import { resolveModel } from "./model-env.js";

export interface ValidateOptions {
  cwd?: string;
  configPath?: string;
}

export interface ValidateResult {
  ok: boolean;
  configPath: string;
  errors: string[];
  warnings: string[];
  manifest: AgentManifest | null;
}

export async function validateManifestFile(opts: ValidateOptions = {}): Promise<ValidateResult> {
  const cwd = opts.cwd ?? process.cwd();
  const rel = opts.configPath ?? ".nemesis/ci-agent.yml";
  const configPath = `${cwd === "." ? "" : `${cwd}/`}${rel}`;

  const result: ValidateResult = {
    ok: false,
    configPath,
    errors: [],
    warnings: [],
    manifest: null,
  };

  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    result.errors.push(
      code === "ENOENT"
        ? `${rel} not found — run \`ci-agent init\` first`
        : `cannot read ${rel}: ${String(err)}`,
    );
    return result;
  }

  let doc: unknown;
  try {
    doc = text.trim().startsWith("{") ? JSON.parse(text) : parseYaml(text);
  } catch (err) {
    result.errors.push(`${rel} does not parse: ${String(err)}`);
    return result;
  }

  let manifest: AgentManifest;
  try {
    manifest = parseManifest(doc);
  } catch (err) {
    result.errors.push(`${rel} failed manifest validation: ${String(err)}`);
    return result;
  }

  result.manifest = manifest;
  result.ok = true;

  // Advisory checks — never fatal: a clean checkout has no secrets set.
  const env = process.env;
  if (!env[manifest.llm.apiKeyEnv]) {
    result.warnings.push(
      `${manifest.llm.apiKeyEnv} is not set in this environment — model-backed modes will fail-closed until the secret is configured`,
    );
  }
  // Per-mode tags count too: the action exports OLLAMA_MODEL_REVIEW/_FIX/_SCAN, so checking only the
  // default variable warned about a model the run actually uses.
  const unpinned = (["review", "fix", "scan"] as const).filter(
    (mode) => resolveModel(env, manifest.llm.modelEnv, mode) === "",
  );
  if (unpinned.length > 0) {
    result.warnings.push(
      `no model tag for ${unpinned.join(", ")}: set ${manifest.llm.modelEnv} or the per-mode variable (OLLAMA_MODEL_REVIEW / _FIX / _SCAN)`,
    );
  }
  if (!manifest.toolchain.commands.verify || manifest.toolchain.commands.verify.length === 0) {
    result.warnings.push(
      "toolchain.commands.verify is empty — fix mode cannot run deterministic verification; set it before enabling fix",
    );
  }
  if (manifest.dataPolicy.classification === "internal" && manifest.dataPolicy.sendSourceToCloud) {
    result.warnings.push(
      "dataPolicy.classification is internal with sendSourceToCloud: true — confirm repository-owner approval for source transmission",
    );
  }
  if (manifest.dataPolicy.classification === "proprietary" && !manifest.dataPolicy.sendSourceToCloud) {
    result.warnings.push("proprietary classification: keep sendSourceToCloud: false unless explicitly signed off");
  }

  return result;
}

/** Render the result for the CLI. */
export function formatValidate(result: ValidateResult): string[] {
  const lines: string[] = [];
  if (result.ok) {
    lines.push(`✓ ${result.configPath} is a valid policy manifest`);
    for (const w of result.warnings) lines.push(`! ${w}`);
    if (result.warnings.length === 0) lines.push("no warnings");
  } else {
    for (const e of result.errors) lines.push(`✗ ${e}`);
  }
  return lines;
}
