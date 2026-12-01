/**
 * Policy manifest types (`.nemesis/ci-agent.yml`). Kept apart from the parser so each file stays focused.
 */

export type Autonomy =
  | "comment" // review findings only
  | "issue" // create an issue
  | "draft-pr"; // branch + files + draft PR

export type DataClassification = "public" | "internal" | "proprietary";

export interface ManifestModes {
  review: {
    enabled: boolean;
    autonomy: Autonomy;
    maxChunks: number;
    maxInputTokens: number;
    /** Must-fix findings become issues, so the reported-issue repair can pick them up. */
    findingIssues: {
      enabled: boolean;
      /** At most this many new issues per review. */
      cap: number;
      /** Label on every finding issue; the dedupe query uses it. */
      label: string;
    };
    /** Preconditions checked before any model call (AI reviews cost money). */
    gate: {
      /** A PR carrying this label is never reviewed automatically. */
      skipLabel: string;
      /** The review's own check names, excluded from "all other checks". Case-insensitive. */
      selfChecks: string[];
      /** Unset means no size limit on additions plus deletions. */
      maxChangedLines?: number;
      /** How long to wait for other checks to finish, in seconds (0 disables the wait). */
      waitSeconds: number;
    };
  };
  fix: {
    enabled: boolean;
    autonomy: Autonomy;
    optInLabel: string;
    maxAttempts: number;
    maxFiles: number;
    maxFileBytes: number;
    minConfidence: "high" | "medium" | "low";
  };
  scan: {
    enabled: boolean;
    schedule: "off" | "daily" | "weekly";
    autonomy: Autonomy;
    signals: string[];
  };
  triage: {
    enabled: boolean;
  };
  /**
   * Reported-issue repair: the highest-priority eligible open issue, whoever reported it, becomes a
   * draft PR against the default branch. A person merges it, and merging closes the issue.
   */
  issueRepair: {
    enabled: boolean;
    autonomy: Autonomy;
    /** Attempts per issue, counted from this agent's own markers on the issue. */
    maxAttempts: number;
    maxFiles: number;
    maxEditBytes: number;
    /** Open issues examined per run, highest priority first. */
    pickLimit: number;
    /** Labels that take an issue out of the repair queue. */
    excludedLabels: string[];
  };
}

export interface AgentManifest {
  version: 1;
  enabled: boolean;
  project: {
    name: string;
    type: "auto" | string;
    monorepo: "auto" | boolean;
  };
  toolchain: {
    adapter: "auto" | string;
    commands: {
      install?: string;
      verify?: string[];
      lint?: string;
      formatCheck?: string;
    };
  };
  modes: ManifestModes;
  policy: {
    autoMerge: boolean;
    requireHumanApproval: boolean;
    allowPaths: string[];
    denyPaths: string[];
  };
  dataPolicy: {
    classification: DataClassification;
    sendSourceToCloud: boolean;
    redactPaths: string[];
  };
  llm: {
    provider: string;
    hostEnv: string;
    apiKeyEnv: string;
    modelEnv: string;
  };
  audit: {
    format: "jsonl";
    uploadArtifact: boolean;
  };
}
