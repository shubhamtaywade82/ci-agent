/**
 * GitHub adapter, the issue, label, git-data, check and review-history half: the operations the reported-issue
 * repair, the must-fix filing and the review gate need. Split from repo-host.ts so each file keeps one job.
 *
 * Writes are confined to the agent's own branch prefixes (see AGENT_BRANCH). Reviews and comments are authored by
 * the token's identity; the flows read author types, so a human cannot pass as a bot.
 */

import { Octokit } from "@octokit/rest";
import type { CheckRunSummary, IssueCommentSummary, IssueSummary } from "@nemesis-oss/ci-agent-core";

/** Branch prefixes the adapter will write. Fix PRs stack on a PR head; repair PRs target the default branch. */
export const AGENT_BRANCH = /^nemesis-agent\/(fix|issue)/;
export const MAX_PAGES = 5;

/** GitHub's per-field error code (for example 'already_exists') from a REST error. */
export function errorCodeIs(err: unknown, status: number, code: string): boolean {
  const e = err as { status?: number; response?: { data?: { errors?: Array<{ code?: string }> } } };
  return e.status === status && (e.response?.data?.errors ?? []).some((x) => x.code === code);
}

export interface GitHubRepoHostOptions {
  owner: string;
  repo: string;
  /** Auth token; absence means anonymous (read-only public repos). */
  token?: string;
  /** Octokit instance override (for tests). */
  octokit?: Octokit;
  /** API base URL (GHES support / tests). */
  baseUrl?: string;
}

export class GitHubIssueHost {
  protected readonly octokit: Octokit;
  readonly owner: string;
  readonly repo: string;

  constructor(opts: GitHubRepoHostOptions) {
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.octokit =
      opts.octokit ??
      new Octokit({
        ...(opts.token ? { auth: opts.token } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        userAgent: "nemesis-ci-agent",
      });
  }

  // -- issues -----------------------------------------------------------------

  async listIssues(opts: { state: "open" | "closed" | "all"; label?: string }): Promise<IssueSummary[]> {
    const out: IssueSummary[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await this.octokit.rest.issues.listForRepo({
        owner: this.owner,
        repo: this.repo,
        state: opts.state,
        ...(opts.label !== undefined ? { labels: opts.label } : {}),
        per_page: 100,
        page,
      });
      for (const raw of data) {
        // The issues endpoint also returns pull requests; the repair and filing flows never act on those.
        if (raw.pull_request !== undefined) continue;
        out.push({
          number: raw.number,
          title: raw.title,
          body: raw.body ?? "",
          state: raw.state === "closed" ? "closed" : "open",
          labels: (raw.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
          htmlUrl: raw.html_url,
          createdAt: raw.created_at,
        });
      }
      if (data.length < 100) break;
    }
    return out;
  }

  async ensureLabel(name: string, color = "ededed"): Promise<void> {
    try {
      await this.octokit.rest.issues.createLabel({ owner: this.owner, repo: this.repo, name, color });
    } catch (err) {
      // GitHub answers 422 for an existing label and for a rejected name or colour. Only the first is benign.
      if (errorCodeIs(err, 422, "already_exists")) return;
      throw err;
    }
  }

  async listIssueComments(issue: number): Promise<IssueCommentSummary[]> {
    const out: IssueCommentSummary[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await this.octokit.rest.issues.listComments({
        owner: this.owner,
        repo: this.repo,
        issue_number: issue,
        per_page: 100,
        page,
      });
      for (const c of data) {
        out.push({ id: c.id, body: c.body ?? "", fromBot: c.user?.type === "Bot" });
      }
      if (data.length < 100) break;
    }
    return out;
  }

  async createIssueComment(issue: number, body: string): Promise<number> {
    const { data } = await this.octokit.rest.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: issue,
      body,
    });
    return data.id;
  }

  async updateIssueComment(commentId: number, body: string): Promise<void> {
    await this.octokit.rest.issues.updateComment({ owner: this.owner, repo: this.repo, comment_id: commentId, body });
  }

  async listOpenPullRequestHeads(): Promise<string[]> {
    const heads: string[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await this.octokit.rest.pulls.list({
        owner: this.owner,
        repo: this.repo,
        state: "open",
        per_page: 100,
        page,
      });
      // Only this repository's branches count: a fork PR may use any branch name, and must not block a repair.
      for (const pull of data) {
        if (pull.head.repo?.full_name === `${this.owner}/${this.repo}`) heads.push(pull.head.ref);
      }
      if (data.length < 100) break;
    }
    return heads;
  }

  // -- git data ---------------------------------------------------------------

  async getDefaultBranch(): Promise<string> {
    const { data } = await this.octokit.rest.repos.get({ owner: this.owner, repo: this.repo });
    return data.default_branch;
  }

  async getBranchHeadSha(branch: string): Promise<string> {
    const { data } = await this.octokit.rest.git.getRef({ owner: this.owner, repo: this.repo, ref: `heads/${branch}` });
    return data.object.sha;
  }

  async commitFiles(input: {
    parentSha: string;
    files: ReadonlyArray<{ path: string; content: string }>;
    message: string;
  }): Promise<string> {
    const parent = await this.octokit.rest.git.getCommit({ owner: this.owner, repo: this.repo, commit_sha: input.parentSha });
    const baseTree = parent.data.tree.sha;
    const entries: Array<{ path: string; mode: "100644" | "100755"; type: "blob"; sha: string }> = [];
    for (const file of input.files) {
      const blob = await this.octokit.rest.git.createBlob({
        owner: this.owner,
        repo: this.repo,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        encoding: "base64",
      });
      entries.push({ path: file.path, mode: await this.existingFileMode(baseTree, file.path), type: "blob", sha: blob.data.sha });
    }
    const tree = await this.octokit.rest.git.createTree({ owner: this.owner, repo: this.repo, base_tree: baseTree, tree: entries });
    const commit = await this.octokit.rest.git.createCommit({
      owner: this.owner,
      repo: this.repo,
      message: input.message,
      tree: tree.data.sha,
      parents: [input.parentSha],
    });
    return commit.data.sha;
  }

  // -- checks and review history ------------------------------------------------

  async listCheckRuns(sha: string): Promise<CheckRunSummary[]> {
    const runs: CheckRunSummary[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await this.octokit.rest.checks.listForRef({
        owner: this.owner,
        repo: this.repo,
        ref: sha,
        per_page: 100,
        page,
      });
      for (const run of data.check_runs) {
        runs.push({ name: run.name, status: run.status, conclusion: run.conclusion ?? null });
      }
      if (data.check_runs.length < 100) break;
    }
    // Legacy commit statuses count as checks too. A pending status is still running.
    const statuses = await this.octokit.rest.repos.listCommitStatusesForRef({
      owner: this.owner,
      repo: this.repo,
      ref: sha,
      per_page: 100,
    });
    for (const status of statuses.data) {
      runs.push({
        name: status.context,
        status: status.state === "pending" ? "in_progress" : "completed",
        conclusion: status.state === "pending" ? null : status.state === "success" ? "success" : "failure",
      });
    }
    return runs;
  }

  /**
   * True when the token authenticates as a person. Attempt markers are then user-authored, the attempt cap could
   * never engage, and a repair would retry the same issue forever. An installation token (GitHub App or
   * GITHUB_TOKEN) cannot call /user, which is the expected case.
   */
  async tokenIsUser(): Promise<boolean> {
    try {
      const { data } = await this.octokit.rest.users.getAuthenticated();
      return data.type === "User";
    } catch {
      return false;
    }
  }

  async listReviewBodies(pr: number): Promise<string[]> {
    const bodies: string[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { data } = await this.octokit.rest.pulls.listReviews({
        owner: this.owner,
        repo: this.repo,
        pull_number: pr,
        per_page: 100,
        page,
      });
      for (const review of data) {
        if (review.user?.type === "Bot" && typeof review.body === "string") bodies.push(review.body);
      }
      if (data.length < 100) break;
    }
    return bodies;
  }

  /**
   * Preserve the executable bit when rewriting a file. A truncated tree
   * (huge repos) falls back to 100644 for unseen paths.
   */
  protected async existingFileMode(treeSha: string, path: string): Promise<"100644" | "100755"> {
    try {
      const { data } = await this.octokit.rest.git.getTree({
        owner: this.owner,
        repo: this.repo,
        tree_sha: treeSha,
        recursive: "1",
      });
      const entry = data.tree.find((e) => e.path === path);
      if (entry?.mode === "100755") return "100755";
      return "100644";
    } catch {
      return "100644";
    }
  }
}
