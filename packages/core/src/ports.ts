/**
 * The seams every adapter fills: the version-control host, the CI provider, the structured LLM, and the
 * toolchain detector. Core logic depends only on these interfaces, never on a transport.
 */

import type { LlmUsageInfo, PackageManagerFamily, ProjectProfile, RepoSnapshot } from "./types.js";

// ---------------------------------------------------------------------------
// Ports (the seams every adapter fills)
// ---------------------------------------------------------------------------

export interface PullRequestRef {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  draft: boolean;
  headRefName: string;
  headSha: string;
  headRepoFullName: string;
  /** The branch the PR targets. */
  baseRefName: string;
  /** Label names on the PR. */
  labels: string[];
  /** Additions plus deletions, for the review size budget. */
  changedLines?: number;
}

/** One head a review kind has already run on. The gate reads these, so a head is never reviewed twice. */
export interface ReviewedHead {
  readonly kind: string;
  readonly sha: string;
}

/** A repository issue, as the issue flows read it. Pull requests are never returned as issues. */
export interface IssueSummary {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  htmlUrl: string;
  createdAt: string;
}

/** A comment on an issue. `fromBot` is true only for Bot-typed authors; anyone can comment. */
export interface IssueCommentSummary {
  id: number;
  body: string;
  fromBot: boolean;
}

/** A check run or legacy commit status on a commit. `conclusion` is null while it runs. */
export interface CheckRunSummary {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface ReviewCommentInput {
  path: string;
  line: number; // first line
  endLine?: number; // last line of a multi-line comment
  side: "RIGHT";
  body: string;
}
export interface PullRequestReviewInput {
  /** COMMIT is the only allowed event: the agent never APPROVEs/REQUEST_CHANGES. */
  event: "COMMENT";
  body: string;
  comments: ReviewCommentInput[];
  headSha?: string; // head SHA the diff was built from; comments are pinned to it
}

export interface CreatePullRequestInput {
  title: string;
  head: string;
  base: string;
  body: string;
  draft: boolean;
}

export interface PullRequestCreated {
  number: number;
  htmlUrl: string;
}

export interface IssueInput {
  title: string;
  body: string;
  labels?: string[];
}

/** Version-control host abstraction (GitHub adapter in packages/github). */
export interface RepoHost {
  getPullRequest(pr: number): Promise<PullRequestRef>;
  getDiff(pr: number): Promise<string>;
  getFile(path: string, ref: string): Promise<string>;
  listPullRequestsForSha(sha: string): Promise<number[]>;
  createBranch(name: string, sha: string): Promise<void>;
  putFile(path: string, content: string, branch: string): Promise<void>;
  createPullRequest(input: CreatePullRequestInput): Promise<PullRequestCreated>;
  postReview(pr: number, review: PullRequestReviewInput): Promise<void>;
  createIssue(input: IssueInput): Promise<void>;
  /** Marker comment ledger: hidden HTML marker for fingerprint dedupe. */
  findMarkerComment(pr: number, marker: string): Promise<{ id: number; body: string } | null>;
  /**
   * Commenter permission check for comment-triggered runs: resolves the
   * collaborator permission level for a login (admin/maintain/write/read).
   * `author_association` alone is too coarse — FIRST_TIME_CONTRIBUTOR and
   * COLLABORATOR both need an API check to be meaningful.
   */
  getCollaboratorPermission?(login: string): Promise<string>;
  /** Optional duplicate-fix guard: one deterministic branch per PR head. */
  findExistingAgentFix?(branchName: string): Promise<{ pullRequestUrl: string | null; branchExists: boolean }>;
  updateComment(pr: number, commentId: number, body: string): Promise<void>;
  createComment(pr: number, body: string): Promise<number>;

  // -- issues (must-fix findings and reported-issue repair) -----------------
  /** Issues only (pull requests excluded), all pages, optionally filtered by one label. */
  listIssues(opts: { state: "open" | "closed" | "all"; label?: string }): Promise<IssueSummary[]>;
  /** Creates the label when it is missing. An existing label is not an error. */
  ensureLabel(name: string, color?: string): Promise<void>;
  listIssueComments(issue: number): Promise<IssueCommentSummary[]>;
  createIssueComment(issue: number, body: string): Promise<number>;
  updateIssueComment(commentId: number, body: string): Promise<void>;
  /** Head branch names of every open pull request in this repository (not forks), for duplicate-fix checks. */
  listOpenPullRequestHeads(): Promise<string[]>;
  /** True when the token authenticates as a person, which would make attempt markers user-authored. */
  tokenIsUser?(): Promise<boolean>;

  // -- git data (reported-issue repair commits on the default branch) -------
  getDefaultBranch(): Promise<string>;
  getBranchHeadSha(branch: string): Promise<string>;
  /**
   * Writes the files as one commit on top of `parentSha` and returns its sha, without moving any
   * branch. The caller creates the branch ref at that sha, so a race cannot move a branch unseen.
   */
  commitFiles(input: { parentSha: string; files: ReadonlyArray<{ path: string; content: string }>; message: string }): Promise<string>;

  // -- checks and review history (review gate) ------------------------------
  /** Check runs and legacy commit statuses on a commit. */
  listCheckRuns(sha: string): Promise<CheckRunSummary[]>;
  /** Bodies of reviews posted by bots on a pull request, for head-SHA dedupe. */
  listReviewBodies(pr: number): Promise<string[]>;
}

/** CI system abstraction (GitHub Actions adapter in packages/github). */
export interface CiProvider {
  getRun(runId: string): Promise<{
    id: number;
    name: string;
    conclusion: string | null;
    headSha: string;
    headBranch: string | null;
    htmlUrl: string;
  }>;
  getFailedLogs(runId: string): Promise<string>;
}

/** Structured-output LLM port. Implementations MUST fail closed on parse. */
export interface LlmPort {
  structured<T>(input: {
    schema: object;
    system: string;
    user: string;
    maxInputTokens: number;
    maxOutputTokens: number;
  }): Promise<T & { __usage?: LlmUsageInfo }>;
}

// ---------------------------------------------------------------------------
// Toolchain adapter port
// ---------------------------------------------------------------------------

export interface ToolchainAdapter {
  readonly id: PackageManagerFamily;
  /** Detection signals are file names, never file contents (headless, cheap). */
  detect(repo: RepoSnapshot): Promise<ProjectProfile | null>;
}
