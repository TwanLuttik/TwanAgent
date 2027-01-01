import type { CaptainAvatarType } from "./captain-avatar.ts";
import { isGlobalCaptainHome } from "./captain-profile.ts";
import { projectKey } from "./project-rows.ts";

/** The captain a right-click asked to edit. Null while creating one. */
export type CaptainSettingsTarget = {
  id: string;
  name: string;
  project: string;
  avatar: CaptainAvatarType;
  color: string;
  seed: number;
  tab?: "routines" | "macros" | "memory";
};

let open = false;
let requested = "";
let editing: CaptainSettingsTarget | null = null;
let deleting: CaptainSettingsTarget | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function createCaptainOpen(): boolean {
  return open;
}

export function captainSettingsTarget(): CaptainSettingsTarget | null {
  return editing;
}

/** The project whose menu asked for a new captain. Empty when none did. */
export function createCaptainProject(): string {
  return requested;
}

/** Create mode. Clears a captain that was being edited. */
export function setCreateCaptainOpen(next: boolean, project = ""): void {
  const wanted = next ? project.trim() : "";
  if (open === next && editing === null && requested === wanted) return;
  open = next;
  editing = null;
  requested = wanted;
  emit();
}

/** Whether a captain can live at this path. Every captain needs a real project. */
export function isCaptainProject(path: string | null | undefined): boolean {
  const home = (path ?? "").trim();
  return Boolean(home) && !isGlobalCaptainHome(home) && !home.startsWith("twanagent://");
}

/**
 * The project a new captain starts with: the one whose menu asked, else the
 * current one. Empty when neither is usable, so the user has to pick.
 */
export function defaultCaptainProject(
  projects: readonly { path: string; missing?: boolean }[],
  asked: string,
  current: string,
  linked: readonly { path: string; main?: boolean; bare?: boolean }[] = [],
): string {
  const find = (path: string) => {
    const key = projectKey(path.trim());
    return projects.find((row) => row.path && projectKey(row.path) === key);
  };
  const usable = (path: string, unlisted: boolean): string => {
    const home = path.trim();
    if (!isCaptainProject(home)) return "";
    const row = find(home);
    if (row) return row.missing ? "" : row.path;
    if (unlisted) return home;
    // A linked worktree is not listed on its own. It counts when its repo is.
    const key = projectKey(home);
    const tree = linked.find((item) => !item.main && !item.bare && projectKey(item.path) === key);
    const repo = linked.find((item) => item.main);
    const parent = tree && repo ? find(repo.path) : undefined;
    return parent && !parent.missing ? home : "";
  };
  return usable(asked, true) || usable(current, false);
}

/** Settings for one captain. Null closes the dialog. */
export function setCaptainSettingsOpen(target: CaptainSettingsTarget | null): void {
  if (!target) {
    if (!open && editing === null) return;
    open = false;
    editing = null;
    requested = "";
    emit();
    return;
  }
  open = true;
  editing = target;
  requested = "";
  emit();
}

export function captainDeleteTarget(): CaptainSettingsTarget | null {
  return deleting;
}

/** Ask to delete one captain. Null dismisses the confirm. */
export function setCaptainDeleteTarget(target: CaptainSettingsTarget | null): void {
  if (deleting === target) return;
  deleting = target;
  emit();
}

export function subscribeCreateCaptain(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}
