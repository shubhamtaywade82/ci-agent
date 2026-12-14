import { describe, expect, it } from "vitest";
import { Octokit } from "@octokit/rest";
import { GitHubActionsCiProvider } from "../src/ci-provider.js";
import { GitHubRepoHost } from "../src/repo-host.js";

type Handler = (route: string, params?: Record<string, unknown>) => unknown;

function fakeOctokit(handler: Handler): Octokit {
  return {
    rest: new Proxy({}, {
      get(_t, ns) {
        return new Proxy({}, {
          get(_t2, method) {
            return async (params: Record<string, unknown> = {}) => ({ data: handler(`${String(ns)}.${String(method)}`, params) });
          },
        });
      },
    }),
  } as unknown as Octokit;
}

describe("ci.github binding (T6.1)", () => {
  it("binds CI run and review to the intended commit SHA", async () => {
    const octokit = fakeOctokit((route) => {
      if (route === "actions.getWorkflowRun") {
        return { id: 99, name: "CI", conclusion: "failure", head_sha: "deadbeef", head_branch: "feat/x", html_url: "u" };
      }
      return {};
    });
    const provider = new GitHubActionsCiProvider({ owner: "a", repo: "b", token: "t", octokit, fetchImpl: (async () => new Response("")) as typeof fetch });
    const run = await provider.getRun("99");
    expect(run.headSha).toBe("deadbeef");

    const seen: Array<{ route: string; params: Record<string, unknown> }> = [];
    const hostOctokit = fakeOctokit((route, params) => {
      seen.push({ route, params: params ?? {} });
      return {};
    });
    const host = new GitHubRepoHost({ owner: "a", repo: "b", octokit: hostOctokit });
    await host.postReview(7, { event: "COMMENT", body: "ok", comments: [{ path: "a.ts", line: 1, side: "RIGHT", body: "x" }], headSha: "deadbeef" } as any);
    const review = seen.find((s) => s.route === "pulls.createReview");
    expect(review?.params["commit_id"]).toBe("deadbeef");
  });
});
