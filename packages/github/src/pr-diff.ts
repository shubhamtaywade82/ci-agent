/**
 * Fallback PR diff for pull requests whose unified diff GitHub refuses to
 * serve (406 too_large above 20,000 lines). Rebuilt from per-file patches.
 * Extracted so GitHubRepoHost stays within the repository line budget.
 */

import type { Octokit } from "@octokit/rest";

interface PrFileEntry {
  filename: string;
  previous_filename?: string;
  status: string;
  patch?: string;
}

export function isDiffTooLarge(err: unknown): boolean {
  const e = err as { status?: number; message?: string } | null;
  if (!e) return false;
  return e.status === 406 || /too_large|diff exceeded the maximum/i.test(e.message ?? "");
}

function fileEntryToDiff(f: PrFileEntry): string {
  const oldPath = f.previous_filename ?? f.filename;
  const lines = [`diff --git a/${oldPath} b/${f.filename}`];
  if (f.status === "renamed" && f.previous_filename) {
    lines.push(`rename from ${f.previous_filename}`, `rename to ${f.filename}`);
  }
  if (f.status === "added") lines.push("new file mode 100644");
  if (f.status === "removed") lines.push("deleted file mode 100644");
  if (f.patch === undefined) {
    lines.push(`Binary files a/${oldPath} and b/${f.filename} differ`);
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    f.status === "added" ? "--- /dev/null" : `--- a/${oldPath}`,
    f.status === "removed" ? "+++ /dev/null" : `+++ b/${f.filename}`,
    f.patch,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Unified diff assembled from `pulls.listFiles` patches. GitHub caps that
 * listing at 3,000 files and omits `patch` for binary or oversized files;
 * those files are emitted as binary so the parser excludes them.
 */
export async function fetchDiffFromFiles(
  octokit: Octokit,
  owner: string,
  repo: string,
  pr: number,
): Promise<string> {
  const perPage = 100;
  const maxPages = 30;
  const out: string[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const { data } = await octokit.rest.pulls.listFiles({
      owner,
      repo,
      pull_number: pr,
      per_page: perPage,
      page,
    });
    const files = data as PrFileEntry[];
    for (const f of files) out.push(fileEntryToDiff(f));
    if (files.length < perPage) break;
  }
  return out.join("");
}
