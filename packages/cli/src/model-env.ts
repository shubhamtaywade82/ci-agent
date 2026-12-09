// packages/cli/src/model-env.ts
//
// Which Ollama model tag a mode runs. The action exports one variable per mode (OLLAMA_MODEL_REVIEW,
// OLLAMA_MODEL_FIX, OLLAMA_MODEL_SCAN) from its model-* inputs, and its ollama-model input is the default
// for modes whose tag is unset. The core used to read only the manifest's default variable, which ignored
// the per-mode tags entirely, so a review with only OLLAMA_MODEL_REVIEW set had no model.

import type { AgentMode } from "@nemesis-oss/ci-agent-core";

export type EnvLike = Readonly<Record<string, string | undefined>>;

const MODE_MODEL_VAR: Partial<Record<AgentMode, string>> = {
  review: "OLLAMA_MODEL_REVIEW",
  "artifact-review": "OLLAMA_MODEL_REVIEW",
  fix: "OLLAMA_MODEL_FIX",
  "fix-issue": "OLLAMA_MODEL_FIX",
  scan: "OLLAMA_MODEL_SCAN",
};

/** The tag for a mode: its per-mode variable when set, else the default variable, else the empty string. */
export function resolveModel(env: EnvLike, defaultVar: string, mode: AgentMode): string {
  const perMode = MODE_MODEL_VAR[mode];
  const fromMode = perMode === undefined ? undefined : env[perMode];
  return fromMode || env[defaultVar] || "";
}
