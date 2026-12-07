/**
 * Doctor: pre-flight checks for adoption (the V-checklist, automated).
 *
 * Each check is local and hermetic (no network calls in v1 apart from an
 * optional reachability probe when a key is present) — designed to run in
 * `workflow_dispatch` before the first review/fix run.
 */

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { parse as parseYaml } from "yaml";
import { parseManifest, DEFAULT_MANIFEST } from "@nemesis-oss/ci-agent-core";
import { probeOllamaCloud } from "@nemesis-oss/ci-agent-ollama-cloud";
import { readFile } from "node:fs/promises";
import { resolveModel } from "./model-env.js";

export interface DoctorCheck {
  id: string;
  title: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface DoctorOptions {
  /** Run optional 3-gate live Ollama Cloud connectivity canary when OLLAMA_API_KEY is set. */
  probe?: boolean;
  /** Override fetch for offline unit tests. */
  fetch?: typeof fetch;
}

export async function doctor(
  env: NodeJS.ProcessEnv = process.env,
  opts: DoctorOptions = {},
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  // D1: manifest present & valid
  try {
    const manifestText = await readFile(".nemesis/ci-agent.yml", "utf8");
    parseManifest(parseYaml(manifestText));
    checks.push({ id: "manifest", title: "Policy manifest", status: "pass", detail: ".nemesis/ci-agent.yml parses" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      checks.push({ id: "manifest", title: "Policy manifest", status: "warn", detail: "absent — built-in conservative defaults will apply" });
    } else {
      checks.push({ id: "manifest", title: "Policy manifest", status: "fail", detail: String(err) });
    }
  }

  // D2: required secrets/vars
  const apiKey = env.OLLAMA_API_KEY;
  checks.push({
    id: "ollama-key",
    title: "OLLAMA_API_KEY",
    status: apiKey ? "pass" : "fail",
    detail: apiKey ? "set" : "missing — LLM port cannot be constructed (fail-closed)",
  });

  const host = env.OLLAMA_HOST ?? "https://ollama.com";
  checks.push({
    id: "ollama-host",
    title: "OLLAMA_HOST",
    status: host === "https://ollama.com" ? "pass" : "warn",
    detail: host === "https://ollama.com" ? "default cloud endpoint" : `custom endpoint ${host} — verify it is a cloud endpoint, not a local daemon`,
  });

  // The canary and the review path share the review tag: OLLAMA_MODEL_REVIEW, else OLLAMA_MODEL.
  const model = resolveModel(env, "OLLAMA_MODEL", "review");
  checks.push({
    id: "ollama-model",
    title: "OLLAMA_MODEL_REVIEW / OLLAMA_MODEL",
    status: model ? "pass" : "fail",
    detail: model
      ? `"${model}" (pin via repository Variables, not in code)`
      : "missing — pin the model tag via vars.OLLAMA_MODEL_REVIEW (or vars.OLLAMA_MODEL)",
  });

  // D3: GitHub auth
  const ghToken = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  checks.push({
    id: "gh-token",
    title: "GitHub token",
    status: ghToken ? "pass" : "fail",
    detail: ghToken
      ? "GH_TOKEN/GITHUB_TOKEN set (for fix: must be a GitHub App installation token so CI triggers on the draft PR)"
      : "missing",
  });

  // D4: CI workflow name(s) for workflow_run coupling — advisory only
  const workflowName = env.CI_WORKFLOW_NAME;
  checks.push({
    id: "ci-workflow-name",
    title: "CI workflow name (workflow_run coupling)",
    status: workflowName ? "pass" : "warn",
    detail: workflowName
      ? `"${workflowName}" (workflow_run filters on the workflow name, not the filename)`
      : "not set — fix mode needs the exact workflow name of your verify pipeline (V4)",
  });

  // D5: optional live Ollama Cloud connectivity canary (--probe)
  if (opts.probe) {
    if (!apiKey) {
      checks.push({
        id: "ollama-probe",
        title: "Ollama Cloud canary probe",
        status: "warn",
        detail: "OLLAMA_API_KEY not configured — connectivity canary skipped (explicit skip, not failure)",
      });
    } else {
      const probe = await probeOllamaCloud({
        host,
        apiKey,
        model: model ?? "",
        fetch: opts.fetch,
      });
      checks.push({
        id: "ollama-probe",
        title: "Ollama Cloud canary probe",
        status: probe.ok ? (probe.skipped ? "warn" : "pass") : "fail",
        detail: probe.detail,
      });
    }
  }

  return checks;
}

export function doctorVerdict(checks: DoctorCheck[]): "pass" | "fail" {
  return checks.some((c) => c.status === "fail") ? "fail" : "pass";
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export { DEFAULT_MANIFEST };
