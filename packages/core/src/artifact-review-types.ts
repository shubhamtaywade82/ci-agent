/**
 * Generic Review Unit and Artifact Review result contracts (CIA-004, CIA-006).
 * Kept completely technology-neutral so any artifact repository (skills, specs,
 * ADRs, runbooks, policies) can supply bounded units for cloud review.
 */

import { normalizeRepoPath } from "./policy.js";
import type { Confidence, Severity } from "./types.js";

export interface ReviewUnit {
  id: string;
  kind: string;
  sourceSha: string;
  unitHash: string;
  primaryPaths: string[];
  contextPaths: string[];
  reviewProfile: string;
  rubricVersion: string;
  maxFiles?: number;
  maxInputTokens?: number;
}

export interface ArtifactFinding {
  category: string;
  severity: Severity;
  path: string;
  startLine: number;
  endLine: number;
  evidence: string;
  problem: string;
  recommendation: string;
  confidence: Confidence;
  fixClass: "auto-low-risk" | "human-approved" | "requires-human";
}

export interface ArtifactReviewResult {
  unitId: string;
  sourceSha: string;
  unitHash: string;
  rubricVersion: string;
  summary: string;
  findings: ArtifactFinding[];
}

export interface ArtifactReviewOutcome {
  outcome: "issues-created" | "skipped" | "aborted" | "no-findings";
  issues: number;
  unitId?: string;
  reason?: string;
}

function requireNonEmptyStr(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim().length === 0) {
    throw new Error(`review-unit: ${field} must be a non-empty string`);
  }
  return v;
}

function normalizePathList(v: unknown, field: string, required: boolean): string[] {
  if (v === undefined && !required) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new Error(`review-unit: ${field} must be a string array`);
  }
  if (required && v.length === 0) throw new Error(`review-unit: ${field} must not be empty`);
  const out: string[] = [];
  for (const raw of v) {
    const clean = normalizeRepoPath(raw);
    if (clean === null) throw new Error(`review-unit: unsafe path in ${field}: ${raw}`);
    out.push(clean);
  }
  return [...new Set(out)];
}

/** Parse and validate an untrusted ReviewUnit descriptor (fail-closed). */
export function parseReviewUnit(input: unknown): ReviewUnit {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("review-unit: expected an object at root");
  }
  const r = input as Record<string, unknown>;
  const unit: ReviewUnit = {
    id: requireNonEmptyStr(r.id, "id"),
    kind: requireNonEmptyStr(r.kind, "kind"),
    sourceSha: requireNonEmptyStr(r.sourceSha, "sourceSha"),
    unitHash: requireNonEmptyStr(r.unitHash, "unitHash"),
    primaryPaths: normalizePathList(r.primaryPaths, "primaryPaths", true),
    contextPaths: normalizePathList(r.contextPaths, "contextPaths", false),
    reviewProfile: requireNonEmptyStr(r.reviewProfile, "reviewProfile"),
    rubricVersion: requireNonEmptyStr(r.rubricVersion, "rubricVersion"),
  };
  if (typeof r.maxFiles === "number" && Number.isInteger(r.maxFiles) && r.maxFiles > 0) {
    unit.maxFiles = r.maxFiles;
  }
  if (typeof r.maxInputTokens === "number" && Number.isInteger(r.maxInputTokens) && r.maxInputTokens > 0) {
    unit.maxInputTokens = r.maxInputTokens;
  }
  return unit;
}
