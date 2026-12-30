import { invoke } from "@tauri-apps/api/core";
import type { ActionRun } from "../github-actions";
import { expiringStorage } from "../storage-cache";

export type GitChange = {
  path: string;
  original?: string | null;
  status: string;
  staged: boolean;
  unstaged?: boolean;
  additions: number;
  deletions: number;
};
export type GitBranches = { current: string | null; branches: string[]; repo?: boolean };
export type GitRepoSummary = {
  repo: boolean;
  current: string | null;
  detached: boolean;
  commit: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
};
export type GitCommit = {
  hash: string;
  short: string;
  author: string;
  at: string;
  subject: string;
};
export type GitIdentity = { name: string; email: string; configured: boolean };
export type GitWorktree = {
  path: string;
  head?: string | null;
  branch?: string | null;
  bare: boolean;
  detached: boolean;
  main: boolean;
};
export type GitWorktreeAdd = { worktrees: GitWorktree[]; opened: string };
export type GitPullRequest = {
  number: number;
  title: string;
  branch: string;
  head: string;
  url: string;
  /** False once GitHub has closed or merged it. Git still advertises the head. */
  open?: boolean;
};

export type GitPullRequestChecks = { pass: number; fail: number; pending: number };

export type GitPullRequestCommit = {
  hash: string;
  short: string;
  author: string;
  at: string;
  subject: string;
};

export type GitPullRequestFile = { path: string; additions: number; deletions: number };

/** The pull request for the branch that is checked out. Null when this branch has none. */
export type GitBranchPullRequest = {
  number: number;
  title: string;
  /** open, draft, merged, or closed. */
  state: string;
  body: string;
  author: string;
  base: string;
  head: string;
  url: string;
  additions: number;
  deletions: number;
  changed: number;
  /** approved, changes, review, or empty when GitHub has no decision yet. */
  review: string;
  checks: GitPullRequestChecks;
  commits: GitPullRequestCommit[];
  files: GitPullRequestFile[];
};

export function gitStatus(workspace: string, stats = false): Promise<GitChange[]> {
  return invoke("git_status", { workspace, stats });
}

export type GitIgnored = { repo: boolean; paths: string[] };

/** Ignored paths when this folder is a git checkout. `repo` is false otherwise. */
export function gitIgnored(workspace: string): Promise<GitIgnored> {
  return invoke("git_ignored", { workspace });
}

export function gitDiff(workspace: string, path = ""): Promise<string> {
  return invoke("git_diff", { workspace, path });
}

export function gitBranches(workspace: string): Promise<GitBranches> {
  return invoke("git_branches", { workspace });
}

export function gitSwitch(workspace: string, name: string): Promise<GitBranches> {
  return invoke("git_switch", { workspace, name });
}

export function gitSummary(workspace: string): Promise<GitRepoSummary> {
  return invoke("git_summary", { workspace });
}

/** Branch label for a folder that is not the open workspace. Does not register it. */
export function gitProjectSummary(path: string): Promise<GitRepoSummary> {
  return invoke("git_project_summary", { path });
}

export function gitCreateBranch(workspace: string, name: string, checkout = true): Promise<GitBranches> {
  return invoke("git_create_branch", { workspace, name, checkout });
}

export function gitStage(workspace: string, paths: string[]): Promise<GitChange[]> {
  return invoke("git_stage", { workspace, paths });
}

export function gitUnstage(workspace: string, paths: string[]): Promise<GitChange[]> {
  return invoke("git_unstage", { workspace, paths });
}

export function gitDiscard(workspace: string, paths: string[]): Promise<GitChange[]> {
  return invoke("git_discard", { workspace, paths });
}

export function gitCommit(workspace: string, message: string): Promise<string> {
  return invoke("git_commit", { workspace, message });
}

export function gitIdentity(workspace: string): Promise<GitIdentity> {
  return invoke("git_identity", { workspace });
}

export function gitSetIdentity(workspace: string, name: string, email: string): Promise<GitIdentity> {
  return invoke("git_set_identity", { workspace, name, email });
}

export function gitSync(workspace: string, action: "fetch" | "pull" | "push" | "publish"): Promise<string> {
  return invoke("git_sync", { workspace, action });
}

export function gitStash(workspace: string, action: "push" | "pop" | "list", message = ""): Promise<string> {
  return invoke("git_stash", { workspace, action, message });
}

export function gitLog(workspace: string, limit = 40): Promise<GitCommit[]> {
  return invoke("git_log", { workspace, limit });
}

export function gitShow(workspace: string, hash: string): Promise<string> {
  return invoke("git_show", { workspace, hash });
}

export function gitFileAt(workspace: string, path: string, revision = "HEAD"): Promise<string> {
  return invoke("git_file_at", { workspace, path, revision });
}

export function gitWorktrees(workspace: string): Promise<GitWorktree[]> {
  return invoke("git_worktrees", { workspace });
}

/** GitHub pull requests for this repo, open and closed. Empty when it is not a GitHub remote. */
export function gitPullRequests(workspace: string): Promise<GitPullRequest[]> {
  return invoke("git_pull_requests", { workspace });
}

/** The list saved after the last refresh. Empty until one has landed. */
export function gitPullRequestsCached(workspace: string): Promise<GitPullRequest[]> {
  return invoke("git_pull_requests_cached", { workspace });
}

/** Fetch one open pull request into a sibling worktree and return that checkout. */
export function gitBranchPullRequest(workspace: string): Promise<GitBranchPullRequest | null> {
  return invoke("git_branch_pull_request", { workspace });
}

export type GitPullRequestCheck = { name: string; state: string; url: string };

export type GitPullRequestNote = {
  author: string;
  body: string;
  at: string;
  /** comment or review. */
  kind: string;
};

/** One pull request, loaded from `gh` for the in-app screen. */
export type GitPullRequestPage = {
  number: number;
  title: string;
  state: string;
  body: string;
  author: string;
  base: string;
  head: string;
  url: string;
  additions: number;
  deletions: number;
  changed: number;
  review: string;
  checks: GitPullRequestCheck[];
  conversation: GitPullRequestNote[];
  commits: GitPullRequestCommit[];
  files: GitPullRequestFile[];
  diff: string;
  diff_clipped: boolean;
};

/** Header, description, conversation, commits, checks, and the diff. */
export function gitPullRequestPage(owner: string, repo: string, number: number): Promise<GitPullRequestPage> {
  return invoke("git_pull_request_page", { owner, repo, number });
}

/** A pull request `gh` created, or the open one this branch already had. */
export type GitCreatedPullRequest = {
  number: number;
  title: string;
  url: string;
  owner: string;
  repo: string;
  /** False when GitHub already had an open request for this branch. */
  created: boolean;
};

/** Editable title, body, and commit message. `existing` is set when this branch is already open. */
export type GitPullRequestDraft = {
  title: string;
  body: string;
  commit: string;
  dirty: boolean;
  existing: GitCreatedPullRequest | null;
};

/** Suggested text from the branch and diff. Fails when this folder is not a GitHub remote. */
export function gitPullRequestDraft(workspace: string, message = ""): Promise<GitPullRequestDraft> {
  return invoke("git_pull_request_draft", { workspace, message });
}

/** `gh pr create` for the checked-out branch. An open request is returned instead of a second one. */
export function gitCreatePullRequest(workspace: string, title: string, body: string): Promise<GitCreatedPullRequest> {
  return invoke("git_create_pull_request", { workspace, title, body });
}

/** Recent Actions runs for this repo, and when they were fetched. Null when it is not GitHub. */
export type GitActionsSnapshot = {
  runs: ActionRun[];
  fetched_at: string;
};

/** The list saved after the last refresh. Null until one has landed, or when this is not GitHub. */
export function gitActionsCached(workspace: string): Promise<GitActionsSnapshot | null> {
  return invoke("git_actions_cached", { workspace });
}

/** One `gh run list`. A failure rejects and leaves the saved list in place. */
export function gitActions(workspace: string): Promise<GitActionsSnapshot | null> {
  return invoke("git_actions", { workspace });
}

export function gitPullRequestCheckout(workspace: string, number: number): Promise<GitWorktreeAdd> {
  return invoke("git_pull_request_checkout", { workspace, number });
}

export function gitWorktreeAdd(workspace: string, branch: string, create = true): Promise<GitWorktreeAdd> {
  return expiringStorage(workspace, invoke("git_worktree_add", { workspace, branch, create }));
}

/** Rename a linked worktree's branch and move its folder. Chats stay with the folder. */
export function gitWorktreeRename(workspace: string, path: string, branch: string): Promise<GitWorktreeAdd> {
  return expiringStorage(path, invoke("git_worktree_rename", { workspace, path, branch }));
}

export function gitWorktreeRemove(workspace: string, path: string): Promise<GitWorktree[]> {
  return expiringStorage(path, invoke("git_worktree_remove", { workspace, path }));
}
