import { invoke } from "@tauri-apps/api/core";
import { expiringStorage } from "../storage-cache";
import type { GitWorktree } from "./git";

export function projectsRoot(): Promise<string> {
  return invoke("projects_root");
}

export type ProjectPathMove = { from: string; to: string };

export type ProjectsLocation = {
  root: string;
  legacy_root: string;
  moves: ProjectPathMove[];
};

export function projectsLocation(): Promise<ProjectsLocation> {
  return invoke("projects_location");
}

export function listProjects(): Promise<FolderSuggestion[]> {
  return invoke("list_projects");
}

/** Point a saved project at a folder that now holds it. Chats stay with the project. */
export function relocateProject(from: string, to: string): Promise<FolderSuggestion> {
  return invoke("relocate_project", { from, to });
}

export function addProject(path: string): Promise<FolderSuggestion> {
  return invoke("app_add_project", { path });
}

export function removeProject(path: string): Promise<boolean> {
  return invoke("app_remove_project", { path });
}

export function reorderProjects(paths: string[]): Promise<FolderSuggestion[]> {
  return invoke("app_reorder_projects", { paths });
}

export function getAppSetting(key: string): Promise<string | null> {
  return invoke("app_get_setting", { key });
}

export function setAppSetting(key: string, value: string): Promise<void> {
  return invoke("app_set_setting", { key, value });
}

export function openFolder(path: string): Promise<string> {
  return invoke("open_folder", { path });
}

export type FolderSuggestion = { name: string; path: string; missing?: boolean };

export function suggestFolders(path: string): Promise<FolderSuggestion[]> {
  return invoke("suggest_folders", { path });
}

export function createProject(name: string): Promise<string> {
  return invoke("create_project", { name });
}

export type ProjectGroupMember = { path: string; alias: string; name: string };

export type ProjectGroup = { path: string; name: string; members: ProjectGroupMember[] };

export function listProjectGroups(): Promise<ProjectGroup[]> {
  return invoke("list_project_groups");
}

export function createProjectGroup(name: string, paths: string[]): Promise<ProjectGroup> {
  return invoke("create_project_group", { name, paths });
}

export function addGroupMember(group: string, path: string): Promise<ProjectGroupMember> {
  return invoke("add_group_member", { group, path });
}

export function removeGroupMember(group: string, path: string): Promise<void> {
  return invoke("remove_group_member", { group, path });
}

export function deleteProjectGroup(path: string): Promise<void> {
  return invoke("delete_project_group", { path });
}

export function deleteProject(path: string): Promise<void> {
  return invoke("delete_project", { path });
}

export type WorktreeSize = { path: string; bytes: number };

export type ProjectRemoval = {
  project: number;
  worktrees: number;
  app: number;
  worktree_count: number;
  app_managed: boolean;
  /** One size per linked checkout. Missing on a result saved before sizes were split. */
  worktree_sizes?: WorktreeSize[];
  /** Everything the project and its worktrees take. Only `scanProjectStorage` fills this. */
  breakdown?: { repo: number; chats: number; attachments: number };
};

/** Bytes the project folder, its worktrees, and their app data would free. */
export function projectRemoval(path: string): Promise<ProjectRemoval> {
  return invoke("project_removal", { path });
}

/** `background` yields to the others. `force` walks every folder again. */
export type StorageScanMode = "background" | "auto" | "force";

export type ProjectStorageScan = {
  /** Sizes with the split between repo files and TwanAgent's own data. */
  size: ProjectRemoval;
  cleanable: CleanableFolder[];
  branches: GitWorktree[];
  chats: number | null;
  /** Milliseconds since the epoch when the scan began. */
  measured_at: number;
};

export function scanProjectStorage(path: string, mode: StorageScanMode): Promise<ProjectStorageScan> {
  return invoke("scan_project_storage", { path, mode });
}

/** Stops one project's scan, or every scan without a path. */
export function cancelStorageScan(path?: string): Promise<number> {
  return invoke("cancel_storage_scan", { path: path ?? null });
}

export type CleanableKind = "deps" | "rust" | "build" | "venv" | "cache";

/** A generated folder the project can rebuild. */
export type CleanableFolder = {
  path: string;
  /** Path inside its checkout. */
  rel: string;
  kind: CleanableKind;
  /** The linked worktree holding it. */
  worktree?: string;
  bytes: number;
};

export type CleanReport = {
  freed: number;
  removed: string[];
  failed: { path: string; error: string }[];
};

/** The caller applies the report to the saved sizes. */
export function cleanProject(path: string, folders: string[]): Promise<CleanReport> {
  return invoke("clean_project", { path, folders });
}

/** Delete every linked worktree. The main checkout stays. Returns the folders that were removed. */
export function deleteProjectWorktrees(path: string): Promise<string[]> {
  return expiringStorage(path, invoke("delete_project_worktrees", { path }));
}

export function cloneRepo(url: string, name?: string): Promise<string> {
  return invoke("clone_repo", { url, name: name ?? null });
}
