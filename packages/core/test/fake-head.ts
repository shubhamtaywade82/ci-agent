/**
 * A repository head for the context and absence tests. It serves `files`, fails the paths in `failing` with the
 * given status, and answers any other path with 404, as the Octokit adapter does. Every read is recorded.
 */
export function fakeHead(files: Record<string, string>, failing: Record<string, number> = {}) {
  const reads: string[] = [];
  const host = {
    async getFile(path: string): Promise<string> {
      reads.push(path);
      const status = failing[path];
      if (status !== undefined) throw Object.assign(new Error(`status ${status} for ${path}`), { status });
      const content = files[path];
      if (content === undefined) throw Object.assign(new Error(`no file ${path}`), { status: 404 });
      return content;
    },
  };
  return { host, reads };
}
