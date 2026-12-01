/**
 * Offline tests for the adapter methods the ported issue flows and the review gate use. Octokit is stubbed at
 * the route level, as in repo-host.test.ts, so nothing here touches the network.
 */
import { describe, it, expect } from "vitest";
import { Octokit } from "@octokit/rest";
import { GitHubRepoHost } from "../src/repo-host.js";

type Handler = (route: string, params: Record<string, unknown>) => unknown;

function fakeOctokit(handler: Handler): Octokit {
  return {
    rest: new Proxy(
      {},
      {
        get(_t, ns) {
          return new Proxy(
            {},
            {
              get(_t2, method) {
                return async (params: Record<string, unknown> = {}) => ({ data: handler(`${String(ns)}.${String(method)}`, params) });
              },
            },
          );
        },
      },
    ),
  } as unknown as Octokit;
}

function hostWith(handler: Handler): GitHubRepoHost {
  return new GitHubRepoHost({ owner: "acme", repo: "widget", octokit: fakeOctokit(handler) });
}

describe("GitHubRepoHost issue and gate methods", () => {
  it("lists issues without pull requests and maps the fields the flows read", async () => {
    const host = hostWith((route) => {
      if (route === "issues.listForRepo") {
        return [
          { number: 1, title: "A bug", body: null, state: "open", labels: [{ name: "priority:p0" }], html_url: "u1", created_at: "2026-12-01T00:00:00Z" },
          { number: 2, title: "A PR", body: "", state: "open", labels: [], html_url: "u2", created_at: "2026-12-01T00:00:00Z", pull_request: {} },
        ];
      }
      return [];
    });
    const issues = await host.listIssues({ state: "open" });
    expect(issues.map((i) => i.number)).toEqual([1]);
    expect(issues[0]).toMatchObject({ body: "", labels: ["priority:p0"], htmlUrl: "u1", createdAt: "2026-12-01T00:00:00Z" });
  });

  it("creates a label, treating an existing one as success and anything else as an error", async () => {
    const existing = Object.assign(new Error("Validation Failed"), {
      status: 422,
      response: { data: { errors: [{ resource: "Label", code: "already_exists", field: "name" }] } },
    });
    const host = new GitHubRepoHost({
      owner: "acme",
      repo: "widget",
      octokit: {
        rest: {
          issues: {
            createLabel: async () => {
              throw existing;
            },
          },
        },
      } as unknown as Octokit,
    });
    await expect(host.ensureLabel("priority:p1")).resolves.toBeUndefined();

    const invalid = Object.assign(new Error("Validation Failed"), {
      status: 422,
      response: { data: { errors: [{ resource: "Label", code: "invalid", field: "color" }] } },
    });
    const rejecting = new GitHubRepoHost({
      owner: "acme",
      repo: "widget",
      octokit: {
        rest: {
          issues: {
            createLabel: async () => {
              throw invalid;
            },
          },
        },
      } as unknown as Octokit,
    });
    await expect(rejecting.ensureLabel("priority:p1", "nope")).rejects.toThrow("Validation Failed");
  });

  it("marks issue comments by author type, so a human's marker is never bot-authored", async () => {
    const host = hostWith((route) =>
      route === "issues.listComments"
        ? [
            { id: 1, body: "from the agent", user: { login: "github-actions[bot]", type: "Bot" } },
            { id: 2, body: "typed by a person", user: { login: "someone", type: "User" } },
          ]
        : [],
    );
    const comments = await host.listIssueComments(9);
    expect(comments.map((c) => c.fromBot)).toEqual([true, false]);
  });

  it("builds one commit on the parent with a blob per file and no branch movement", async () => {
    const calls: string[] = [];
    const host = hostWith((route, params) => {
      calls.push(route);
      if (route === "git.getCommit") return { tree: { sha: "tree-base" } };
      if (route === "git.createBlob") return { sha: `blob-${String(params.content).length}` };
      if (route === "git.getTree") return { tree: [{ path: "src/a.ts", mode: "100755" }] };
      if (route === "git.createTree") return { sha: "tree-new" };
      if (route === "git.createCommit") return { sha: "commit-new", parents: params.parents };
      return {};
    });
    const sha = await host.commitFiles({ parentSha: "parent", files: [{ path: "src/a.ts", content: "x" }], message: "m" });
    expect(sha).toBe("commit-new");
    expect(calls).not.toContain("git.updateRef");
    expect(calls).not.toContain("git.createRef");
  });

  it("refuses a branch outside the agent prefixes, and accepts the repair prefix", async () => {
    const host = hostWith(() => ({}));
    await expect(host.createBranch("feature/x", "sha")).rejects.toThrow("Refusing non-agent branch prefix");
    await expect(host.createBranch("nemesis-agent/issue-1-attempt-1-r", "sha")).resolves.toBeUndefined();
  });

  it("reports legacy commit statuses as checks, and a pending one as still running", async () => {
    const host = hostWith((route) => {
      if (route === "checks.listForRef") return { check_runs: [{ name: "verify", status: "completed", conclusion: "success" }] };
      if (route === "repos.listCommitStatusesForRef") return [{ context: "legacy", state: "pending" }];
      return {};
    });
    const checks = await host.listCheckRuns("sha");
    expect(checks).toEqual([
      { name: "verify", status: "completed", conclusion: "success" },
      { name: "legacy", status: "in_progress", conclusion: null },
    ]);
  });

  it("keeps the review bodies bots wrote, for the gate's head record", async () => {
    const host = hostWith((route) =>
      route === "pulls.listReviews"
        ? [
            { body: "bot review", user: { type: "Bot" } },
            { body: "a person's words", user: { type: "User" } },
          ]
        : [],
    );
    expect(await host.listReviewBodies(7)).toEqual(["bot review"]);
  });
});

describe("GitHubRepoHost: branches of other repositories and the token's identity", () => {
  it("counts only this repository's open branches, so a fork PR cannot block a repair", async () => {
    const host = hostWith((route) =>
      route === "pulls.list"
        ? [
            { head: { ref: "ai-autofix/issue-7-x", repo: { full_name: "acme/widget" } } },
            { head: { ref: "ai-autofix/issue-7-y", repo: { full_name: "mallory/widget" } } },
            { head: { ref: "feat/z", repo: null } },
          ]
        : [],
    );
    expect(await host.listOpenPullRequestHeads()).toEqual(["ai-autofix/issue-7-x"]);
  });

  it("reports a personal token, and does not report an installation token that cannot read /user", async () => {
    const person = hostWith((route) => (route === "users.getAuthenticated" ? { type: "User" } : {}));
    expect(await person.tokenIsUser()).toBe(true);
    const failing = new GitHubRepoHost({
      owner: "acme",
      repo: "widget",
      octokit: {
        rest: {
          users: {
            getAuthenticated: async () => {
              throw Object.assign(new Error("Resource not accessible by integration"), { status: 403 });
            },
          },
        },
      } as unknown as Octokit,
    });
    expect(await failing.tokenIsUser()).toBe(false);
  });
});
