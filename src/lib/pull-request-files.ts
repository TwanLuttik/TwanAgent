import { groupDiffByFile, parseGitDiff, type DiffLine } from "./git-diff.ts";

export type PullRequestFileStat = { path: string; additions: number; deletions: number };

export type PullRequestFile = PullRequestFileStat & { lines: DiffLine[] };

/** File rows for the pull request, with the diff folded under each path. Headers stay out. */
export function pullRequestFiles(files: PullRequestFileStat[], diff: string): PullRequestFile[] {
  const grouped = new Map<string, DiffLine[]>();
  for (const file of groupDiffByFile(parseGitDiff(diff))) {
    const path = normalizePath(file.path);
    if (!path) continue;
    const lines = file.lines.filter((line) => line.kind !== "meta");
    const prev = grouped.get(path);
    if (prev) prev.push(...lines);
    else grouped.set(path, lines);
  }

  const seen = new Set<string>();
  const out: PullRequestFile[] = [];
  for (const file of files) {
    const path = normalizePath(file.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({
      path,
      additions: file.additions,
      deletions: file.deletions,
      lines: grouped.get(path) ?? [],
    });
  }
  for (const [path, lines] of grouped) {
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({
      path,
      additions: lines.filter((line) => line.kind === "add").length,
      deletions: lines.filter((line) => line.kind === "del").length,
      lines,
    });
  }
  return out;
}

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}
