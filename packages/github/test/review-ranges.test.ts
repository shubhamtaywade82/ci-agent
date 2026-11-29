/**
 * Offline adapter test: a multi-line review comment maps to GitHub's start_line /
 * start_side / line / side, a single-line comment keeps its shape, and the review is
 * pinned to the pull request head SHA.
 */

import { describe, it, expect } from "vitest";
import { Octokit } from "@octokit/rest";
import { GitHubRepoHost } from "../src/repo-host.js";

const PR_DATA = {
  number: 7,
  title: "Fix add",
  body: "desc",
  state: "open",
  draft: false,
  head: { ref: "feat/x", sha: "f00dcafe", repo: { full_name: "acme/widget" } },
  base: { ref: "main", repo: { full_name: "acme/widget" } },
};

interface Call {
  route: string;
  params: Record<string, unknown>;
}

function recordingOctokit(calls: Call[]): Octokit {
  return {
    rest: new Proxy(
      {},
      {
        get(_t, ns) {
          if (ns !== "pulls") return undefined;
          return new Proxy(
            {},
            {
              get(_t2, method) {
                return async (params: Record<string, unknown> = {}) => {
                  calls.push({ route: `pulls.${String(method)}`, params });
                  return { data: method === "get" ? PR_DATA : { id: 1 } };
                };
              },
            },
          );
        },
      },
    ),
  } as unknown as Octokit;
}

describe("GitHubRepoHost.postReview inline mapping", () => {
  it("maps a range to start_line/start_side and keeps a single line unchanged", async () => {
    const calls: Call[] = [];
    const host = new GitHubRepoHost({ owner: "acme", repo: "widget", octokit: recordingOctokit(calls) });

    await host.postReview(7, {
      event: "COMMENT",
      body: "review",
      comments: [
        { path: "src/math.ts", line: 2, endLine: 5, side: "RIGHT", body: "range" },
        { path: "src/math.ts", line: 9, side: "RIGHT", body: "single" },
      ],
    });

    const create = calls.find((c) => c.route === "pulls.createReview");
    expect(create).toBeDefined();
    expect(create!.params).toMatchObject({ event: "COMMENT", commit_id: "f00dcafe" });
    const [range, single] = create!.params.comments as Array<Record<string, unknown>>;
    expect(range).toEqual({
      path: "src/math.ts",
      start_line: 2,
      start_side: "RIGHT",
      line: 5,
      side: "RIGHT",
      body: "range",
    });
    expect(single).toEqual({ path: "src/math.ts", line: 9, side: "RIGHT", body: "single" });
    expect(single).not.toHaveProperty("start_line");
  });

  it("pins comments to the head the review was built from, without re-fetching the PR", async () => {
    const calls: Call[] = [];
    const host = new GitHubRepoHost({ owner: "acme", repo: "widget", octokit: recordingOctokit(calls) });

    await host.postReview(7, {
      event: "COMMENT",
      body: "review",
      comments: [{ path: "src/math.ts", line: 9, side: "RIGHT", body: "x" }],
      headSha: "0ldbuilt0000000000000000000000000000000a",
    });

    expect(calls.map((c) => c.route)).toEqual(["pulls.createReview"]);
    expect(calls[0]!.params).toMatchObject({ commit_id: "0ldbuilt0000000000000000000000000000000a" });
  });
});
