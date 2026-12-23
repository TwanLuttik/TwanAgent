import { folderName, projectKey } from "./core.ts";
import type { GitWorktree } from "./tauri.ts";

export type SettingsWorktreeRow = {
  path: string;
  label: string;
  folder: string;
  main: boolean;
  deletable: boolean;
};

/** Checkouts to show in project settings. The main folder is listed and cannot be deleted. */
export function settingsWorktreeRows(rows: readonly GitWorktree[]): SettingsWorktreeRow[] {
  const out = rows
    .filter((row) => !row.bare)
    .map((row) => ({
      path: row.path,
      label: row.detached || !row.branch?.trim() ? "detached" : row.branch.trim(),
      folder: folderName(row.path),
      main: row.main,
      deletable: !row.main,
    }));
  out.sort((a, b) => Number(b.main) - Number(a.main) || a.label.localeCompare(b.label));
  return out;
}

/**
 * How to remove one linked checkout. The main folder is the git owner.
 * Deleting the folder that is open switches there first, so the app is not left in a deleted directory.
 */
export function settingsWorktreeRemove(
  rows: readonly GitWorktree[],
  path: string,
  openWorkspace: string,
): { owner: string; path: string; switchTo: string | null } | null {
  const listed = settingsWorktreeRows(rows);
  const row = listed.find((item) => projectKey(item.path) === projectKey(path));
  if (!row?.deletable) return null;
  const owner = listed.find((item) => item.main)?.path || openWorkspace;
  if (!owner || projectKey(owner) === projectKey(row.path)) return null;
  const switchTo = projectKey(openWorkspace) === projectKey(row.path) ? owner : null;
  return { owner, path: row.path, switchTo };
}
