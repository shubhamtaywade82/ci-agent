/**
 * Value checks for manifest fields. Each one throws a `manifest: <field>` error, so a bad file is a
 * configuration error, never silently ignored.
 */

import type { AgentManifest, Autonomy } from "./manifest-types.js";

export function requireBool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw new Error(`manifest: ${field} must be a boolean`);
  return v;
}

export function requireAutonomy(v: unknown, field: string): Autonomy {
  if (!["comment", "issue", "draft-pr"].includes(String(v))) {
    throw new Error(`manifest: ${field} must be one of comment|issue|draft-pr`);
  }
  return v as Autonomy;
}

export function requirePositiveInt(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new Error(`manifest: ${field} must be a positive integer`);
  }
  return v;
}

export function requireNonNegativeInt(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`manifest: ${field} must be a non-negative integer`);
  }
  return v;
}

export function requireNonEmptyString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new Error(`manifest: ${field} must be a non-empty string`);
  return v;
}

export function requireStringArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`manifest: ${field} must be a string array`);
  }
  return v as string[];
}

export function requireObject(v: unknown, field: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`manifest: ${field} must be an object`);
  return v as Record<string, unknown>;
}

export type IssueRepairSettings = AgentManifest["modes"]["issueRepair"];

export function parseIssueRepair(input: unknown, base: IssueRepairSettings): IssueRepairSettings {
  const s = requireObject(input, "modes.issueRepair");
  const out: IssueRepairSettings = { ...base, excludedLabels: [...base.excludedLabels] };
  if (s.enabled !== undefined) out.enabled = requireBool(s.enabled, "modes.issueRepair.enabled");
  if (s.autonomy !== undefined) out.autonomy = requireAutonomy(s.autonomy, "modes.issueRepair.autonomy");
  // Repairs are draft PRs only. A direct commit to the default branch is never a valid configuration.
  if (out.autonomy !== "draft-pr") {
    throw new Error("manifest: modes.issueRepair.autonomy must be draft-pr (repairs are never committed directly)");
  }
  if (s.maxAttempts !== undefined) out.maxAttempts = requirePositiveInt(s.maxAttempts, "modes.issueRepair.maxAttempts");
  if (s.maxFiles !== undefined) out.maxFiles = requirePositiveInt(s.maxFiles, "modes.issueRepair.maxFiles");
  if (s.maxEditBytes !== undefined) out.maxEditBytes = requirePositiveInt(s.maxEditBytes, "modes.issueRepair.maxEditBytes");
  if (s.pickLimit !== undefined) out.pickLimit = requirePositiveInt(s.pickLimit, "modes.issueRepair.pickLimit");
  if (s.excludedLabels !== undefined) out.excludedLabels = requireStringArray(s.excludedLabels, "modes.issueRepair.excludedLabels");
  return out;
}
