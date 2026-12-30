import type { GitChangeTreeNode, GitDecorChange } from "./git-changes.ts";
import type { DiffLine } from "./git-diff.ts";

export type StageState = "none" | "some" | "all";

export function hasUnstagedWork(row: GitDecorChange): boolean {
  return !row.staged || Boolean(row.unstaged) || row.status === "untracked";
}

/** How much of these files is staged. `all` means the next click unstages. */
export function stageState(rows: readonly GitDecorChange[]): StageState {
  if (!rows.some((row) => row.staged)) return "none";
  return rows.some(hasUnstagedWork) ? "some" : "all";
}

/** 950 stays 950, 12400 reads 12k. */
export function compactDiffCount(count: number): string {
  if (count < 1000) return String(count);
  if (count < 9950) return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (count < 999_500) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

export function splitGitPath(path: string): { dir: string; name: string } {
  const clean = path.replace(/\\/g, "/");
  const end = clean.endsWith("/") ? clean.length - 1 : clean.length;
  const slash = clean.lastIndexOf("/", end - 1);
  if (slash < 0) return { dir: "", name: clean };
  return { dir: clean.slice(0, slash), name: clean.slice(slash + 1) };
}

/** Folds a chain of folders that each hold one folder into a single `a/b/c` row. */
export function compactGitTree<T extends GitDecorChange>(nodes: GitChangeTreeNode<T>[]): GitChangeTreeNode<T>[] {
  return nodes.map((node) => {
    if (node.kind === "file") return node;
    let dir = node;
    let name = node.name;
    while (dir.children.length === 1 && dir.children[0].kind === "dir") {
      dir = dir.children[0];
      name = `${name}/${dir.name}`;
    }
    return { ...dir, name, children: compactGitTree(dir.children) };
  });
}

export function gitTreeChanges<T extends GitDecorChange>(node: GitChangeTreeNode<T>): T[] {
  return node.kind === "file" ? [node.change] : node.children.flatMap(gitTreeChanges);
}

export type SyncAction = "fetch" | "pull" | "push" | "publish";

function commitsWord(count: number): string {
  return count === 1 ? "1 commit" : `${count} commits`;
}

/** The one sync step worth showing beside the branch. `count` is 0 when nothing is waiting. */
export function primarySync(summary: {
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
} | null): { action: SyncAction; label: string; title: string; count: number } {
  if (!summary || (summary.detached && !summary.upstream)) return { action: "fetch", label: "Fetch", title: "Fetch", count: 0 };
  if (!summary.upstream) return { action: "publish", label: "Publish", title: "Publish branch", count: 0 };
  const { upstream, ahead, behind } = summary;
  if (behind > 0) {
    const also = ahead > 0 ? `, ${ahead} to push` : "";
    return { action: "pull", label: "Pull", title: `Pull ${commitsWord(behind)} from ${upstream}${also}`, count: behind };
  }
  if (ahead > 0) return { action: "push", label: "Push", title: `Push ${commitsWord(ahead)} to ${upstream}`, count: ahead };
  return { action: "fetch", label: "Fetch", title: `Up to date with ${upstream}. Fetch`, count: 0 };
}

export type CommitFile = {
  path: string;
  original?: string;
  status: string;
  /** Shown in place of counts when there is no text diff. */
  note?: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
};

/** `body` is the message without its subject. */
export type CommitDetail = { message: string; body: string; files: CommitFile[]; merge: boolean };

const FILE_RE = /^diff --(?:git|cc|combined) (.+)$/;

function fileFromHeader(header: string): string {
  const text = header.replace(/^"|"$/g, "");
  // `a/x b/x` splits in the middle even when the path holds " b/".
  const half = (text.length - 1) / 2;
  if (text.startsWith("a/") && Number.isInteger(half) && text.slice(half, half + 3) === " b/") {
    if (text.slice(2, half) === text.slice(half + 3)) return text.slice(half + 3);
  }
  const at = text.lastIndexOf(" b/");
  if (at >= 0) return text.slice(at + 3);
  const quoted = text.lastIndexOf(' "b/');
  return quoted >= 0 ? text.slice(quoted + 4) : text;
}

/** Splits `git show --format=fuller` output. Null when the text is something else, such as an error. */
export function parseCommitShow(raw: string): CommitDetail | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (!/^commit [0-9a-f]{7,}/.test(lines[0] ?? "")) return null;
  if (lines[lines.length - 1] === "") lines.pop();
  const message: string[] = [];
  const files: CommitFile[] = [];
  let merge = false;
  let file: CommitFile | null = null;
  let width = 0;

  for (const line of lines.slice(1)) {
    const header = line.match(FILE_RE);
    if (header) {
      file = { path: fileFromHeader(header[1]), status: "modified", additions: 0, deletions: 0, lines: [] };
      files.push(file);
      width = 0;
      continue;
    }
    if (!file) {
      if (line.startsWith("Merge:")) merge = true;
      else if (line.startsWith("    ")) message.push(line.slice(4));
      else if (!line.trim() && message.length) message.push("");
      continue;
    }
    const hunk = line.match(/^(@{2,}) /);
    if (hunk) {
      width = hunk[1].length - 1;
      file.lines.push({ kind: "hunk", text: line });
      continue;
    }
    if (width > 0) {
      if (line.startsWith("\\")) continue;
      const marks = line.slice(0, width);
      const text = line.slice(width);
      if (marks.includes("+")) {
        file.additions += 1;
        file.lines.push({ kind: "add", text });
      } else if (marks.includes("-")) {
        file.deletions += 1;
        file.lines.push({ kind: "del", text });
      } else {
        file.lines.push({ kind: "context", text });
      }
      continue;
    }
    if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename from ")) file.original = line.slice("rename from ".length);
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.note = "Binary";
    else if (line.startsWith("new mode ") && file.status === "modified") file.note = "Mode";
    else if (line.startsWith("rename to ")) {
      file.status = "renamed";
      file.path = line.slice("rename to ".length);
    }
  }
  for (const each of files) if (each.lines.length) delete each.note;
  const text = message.join("\n").trim();
  const gap = text.indexOf("\n\n");
  return {
    message: text,
    body: gap < 0 ? "" : text.slice(gap).trim(),
    files,
    merge,
  };
}
