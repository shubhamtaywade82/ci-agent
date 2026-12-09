/**
 * Read-only GitHub REST queries used by review gating and bounded issue repair.
 * Extracted so GitHubRepoHost stays focused and within the repository line budget.
 */

import type { Octokit } from "@octokit/rest";
import type { CheckRunRef } from "@nemesis-oss/ci-agent-core";

export interface IssueSummary {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
  isPullRequest: boolean;
  createdAt?: string;
}

export async function fetchCheckRunsForRef(
  octokit: Octokit,
  owner: string,
  repo: string,
  ref: string,
): Promise<CheckRunRef[]> {
  const { data } = await octokit.rest.checks.listForRef({ owner, repo, ref, per_page: 100 });
  return data.check_runs.map((c) => ({
    name: c.name,
    status: c.status,
    conclusion: c.conclusion ?? null,
  }));
}

export async function fetchDefaultBranch(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<{ name: string; headSha: string }> {
  const repoResp = await octokit.rest.repos.get({ owner, repo });
  const name = repoResp.data.default_branch;
  const refResp = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${name}` });
  return { name, headSha: refResp.data.object.sha };
}

export async function fetchOpenIssues(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<IssueSummary[]> {
  const { data } = await octokit.rest.issues.listForRepo({ owner, repo, state: "open", per_page: 100 });
  return data.map((item) => ({
    number: item.number,
    title: item.title,
    body: item.body ?? "",
    labels: item.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    state: item.state,
    isPullRequest: Boolean(item.pull_request),
    createdAt: item.created_at,
  }));
}

export async function fetchIssueComments(
  octokit: Octokit,
  owner: string,
  repo: string,
  issueNumber: number,
): Promise<Array<{ id: number; body: string }>> {
  const { data } = await octokit.rest.issues.listComments({
    owner,
    repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  return data.map((c) => ({ id: c.id, body: c.body ?? "" }));
}

export async function fetchSnapshotPaths(
  octokit: Octokit,
  owner: string,
  repo: string,
  ref: string,
): Promise<string[]> {
  const { data } = await octokit.rest.git.getTree({
    owner,
    repo,
    tree_sha: ref,
    recursive: "1",
  });
  return data.tree.filter((e) => e.type === "blob" && Boolean(e.path)).map((e) => e.path as string);
}
