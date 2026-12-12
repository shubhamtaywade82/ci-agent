/**
 * Scan pipeline: deterministic evidence collection → model prioritization.
 *
 * Extracted from run.ts so the composition root stays within its line
 * budget. Runs ONLY the manifest's configured toolchain commands
 * (install → verify[] → lint) with a minimal environment and a per-command
 * timeout (toolchain.commandTimeoutMs), then hands the recorded outcomes to
 * runScan, which asks the model to cluster them into prioritized issues.
 *
 * A green pipeline yields zero findings and the scan skips — nothing to
 * report. A red pipeline yields one bounded finding per failing command.
 */

import { collectScanEvidence, runScan } from "@nemesis-oss/ci-agent-core";
import type {
  AgentManifest,
  AuditStore,
  EvidenceBundle,
  LlmPort,
  ProjectProfile,
  RepoHost,
} from "@nemesis-oss/ci-agent-core";

export interface ScanPipelineInput {
  host: RepoHost;
  llm: LlmPort;
  audit: AuditStore;
  manifest: AgentManifest;
  repo: string;
  /** Branch name to pin the evidence to when the host cannot resolve a SHA. */
  fallbackSha: string;
  /** Checked-out workspace where the toolchain commands run. */
  workspace: string;
}

export type ScanPipelineResult = Awaited<ReturnType<typeof runScan>>;

export async function runScanPipeline(input: ScanPipelineInput): Promise<ScanPipelineResult> {
  const { host, llm, audit, manifest } = input;
  const base = await host.getDefaultBranch?.();
  const sha = base?.headSha ?? input.fallbackSha;
  const task = `scan@${sha.slice(0, 10)}`;

  const profile: ProjectProfile = {
    adapter: (manifest.toolchain.adapter === "auto" ? "unknown" : manifest.toolchain.adapter) as ProjectProfile["adapter"],
    commands: {
      install: manifest.toolchain.commands.install,
      verify: manifest.toolchain.commands.verify ?? [],
      lint: manifest.toolchain.commands.lint,
    },
    packageRoots: [],
  };

  const configured =
    Boolean(profile.commands.install) || profile.commands.verify.length > 0 || Boolean(profile.commands.lint);
  let evidence: EvidenceBundle = {
    repo: input.repo,
    sha,
    profile,
    commands: [],
    reports: {},
    metrics: {},
    findings: [],
  };
  if (configured) {
    evidence = await collectScanEvidence({
      repo: input.repo,
      sha,
      profile,
      cwd: input.workspace,
      timeoutMs: manifest.toolchain.commandTimeoutMs,
      passEnv: manifest.toolchain.passEnv,
    });
    await audit.append({
      at: new Date().toISOString(),
      repo: input.repo,
      mode: "scan",
      task,
      event: "task-start",
      detail: { stage: "evidence-collect", commands: evidence.commands.length, findings: evidence.findings.length },
    });
  }

  return runScan(evidence, {
    llm,
    audit,
    manifest,
    createIssue: async (issue) => {
      await host.createIssue({ title: issue.title, body: issue.body });
    },
  });
}
