import {
  favoriteProjectsFirst,
  isProjectChat,
  nestGroupedProjects,
  projectMenuHit,
  type ProjectGroupRow,
} from "./all-projects.ts";
import { isGlobalCaptainHome } from "./captain-profile.ts";
import { folderName, projectKey } from "./core.ts";
import { formatRelativeAge } from "./relative-time.ts";

export type SettingsChatSource = {
  id?: string;
  kind?: string | null;
  parent_id?: string | null;
  archived?: boolean;
  updated_at?: string;
};

export type SettingsProjectSource = {
  name: string;
  path: string;
  remote?: boolean;
  missing?: boolean;
  server?: { machineName?: string; host?: string; remotePath?: string } | null;
  conversations?: readonly SettingsChatSource[];
};

export type SettingsProjectPlace = "local" | "cloud";

export type SettingsProject = {
  name: string;
  path: string;
  place: SettingsProjectPlace;
  /** Machine name for a cloud project. Empty on this Mac. */
  machine: string;
  /** Path on the cloud machine. Empty for a local folder. */
  remotePath: string;
  chats: number;
  archived: number;
  /** Newest chat activity, in ms. 0 when there is none. */
  activeAt: number;
  missing: boolean;
  /** Branch names of linked checkouts. */
  worktrees: string[];
  /** Chats of this project with a turn running. */
  running: number;
};

/** Linked checkouts of one project and the chats stored on them. */
export type SettingsWorktrees = { branches: string[]; chats: readonly SettingsChatSource[] };

/** Split the sidebar's project list. Cloud rows are the ones already marked from the local machine table. */
export function settingsProjectLists(
  groups: readonly SettingsProjectSource[],
  extra: { worktrees?: (path: string) => SettingsWorktrees | null; running?: (id: string) => boolean } = {},
): {
  local: SettingsProject[];
  cloud: SettingsProject[];
} {
  const local: SettingsProject[] = [];
  const cloud: SettingsProject[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const path = group.path.trim();
    if (!path || isGlobalCaptainHome(path)) continue;
    const key = projectKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const place: SettingsProjectPlace = group.remote ? "cloud" : "local";
    const trees = place === "local" ? (extra.worktrees?.(path) ?? null) : null;
    const ids = new Set<string>();
    const chats = [...(group.conversations ?? []), ...(trees?.chats ?? [])].filter((chat) => {
      if (!isProjectChat(chat)) return false;
      if (!chat.id) return true;
      if (ids.has(chat.id)) return false;
      ids.add(chat.id);
      return true;
    });
    const open = chats.filter((chat) => !chat.archived);
    const row: SettingsProject = {
      name: group.name.trim() || folderName(path),
      path,
      place,
      machine: place === "cloud" ? group.server?.machineName?.trim() || group.server?.host?.trim() || "Cloud" : "",
      remotePath: place === "cloud" ? group.server?.remotePath?.trim() || "" : "",
      chats: open.length,
      archived: chats.length - open.length,
      activeAt: chats.reduce((latest, chat) => Math.max(latest, Date.parse(chat.updated_at ?? "") || 0), 0),
      missing: place === "local" && group.missing === true,
      worktrees: trees?.branches ?? [],
      running: extra.running ? open.filter((chat) => chat.id && extra.running!(chat.id)).length : 0,
    };
    (place === "cloud" ? cloud : local).push(row);
  }
  local.sort(byName);
  cloud.sort(byName);
  return { local, cloud };
}

function byName(a: SettingsProject, b: SettingsProject): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
}

export const SETTINGS_PROJECT_SORTS = [
  { id: "recent", label: "Recent" },
  { id: "name", label: "Name" },
  { id: "chats", label: "Most chats" },
] as const;

export type SettingsProjectSort = (typeof SETTINGS_PROJECT_SORTS)[number]["id"];

export type SettingsProjectItem = {
  row: SettingsProject;
  /** 1 for a project nested under its group. */
  depth: number;
  /** Set on a group's own row. */
  members?: number;
  /** Path of the group a nested project belongs to. */
  group?: string;
};

export function settingsProjectHit(row: SettingsProject, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (row.machine.toLowerCase().includes(q)) return true;
  return projectMenuHit({ name: row.name, path: row.remotePath || row.path }, q);
}

/** Favorites first, then the chosen order. A group sorts by its newest or busiest total and keeps its members under it. */
export function arrangeSettingsProjects(
  rows: readonly SettingsProject[],
  {
    query = "",
    sort = "recent",
    favorites = [],
    groups = [],
  }: { query?: string; sort?: SettingsProjectSort; favorites?: readonly string[]; groups?: ProjectGroupRow[] } = {},
): SettingsProjectItem[] {
  const listed = new Set(rows.map((row) => projectKey(row.path)));
  const present = groups.filter((group) => listed.has(projectKey(group.path)));
  const { top, byGroup } = nestGroupedProjects([...rows], present);
  const groupKeys = new Set(present.map((group) => projectKey(group.path)));
  const entries = top.map((row) => {
    const members = byGroup.get(projectKey(row.path)) ?? [];
    return {
      row,
      path: row.path,
      members,
      activeAt: Math.max(row.activeAt, ...members.map((member) => member.activeAt)),
      chats: row.chats + members.reduce((sum, member) => sum + member.chats, 0),
    };
  });
  entries.sort((a, b) => {
    if (sort === "recent" && a.activeAt !== b.activeAt) return b.activeAt - a.activeAt;
    if (sort === "chats" && a.chats !== b.chats) return b.chats - a.chats;
    return byName(a.row, b.row);
  });
  const out: SettingsProjectItem[] = [];
  for (const { row, members } of favoriteProjectsFirst(entries, favorites)) {
    const hit = settingsProjectHit(row, query);
    const shown = hit ? members : members.filter((member) => settingsProjectHit(member, query));
    if (!hit && !shown.length) continue;
    out.push(groupKeys.has(projectKey(row.path)) ? { row, depth: 0, members: members.length } : { row, depth: 0 });
    for (const member of shown) out.push({ row: member, depth: 1, group: row.path });
  }
  return out;
}

/** One section per machine, in the order each machine first appears. */
export function settingsProjectsByMachine<T extends { row: SettingsProject } = SettingsProjectItem>(
  items: readonly T[],
): { machine: string; items: T[] }[] {
  const sections = new Map<string, T[]>();
  for (const item of items) {
    const list = sections.get(item.row.machine);
    if (list) list.push(item);
    else sections.set(item.row.machine, [item]);
  }
  return [...sections].map(([machine, list]) => ({ machine, items: list }));
}

/** A home folder reads as `~`. */
export function shortPath(path: string): string {
  const clean = path.trim();
  return clean.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
}

/** The folder a path sits in, shortened. */
export function parentPath(path: string): string {
  const clean = path.trim().replace(/[/\\]+$/, "");
  const cut = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (cut < 0) return "";
  return shortPath(cut === 0 ? "/" : clean.slice(0, cut));
}

export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function activeLabel(at: number, now = Date.now()): string {
  if (!at) return "";
  const age = formatRelativeAge(new Date(at).toISOString(), now);
  return age === "now" ? "Just now" : `${age} ago`;
}

export type ApprovedFolder = {
  path: string;
  name: string;
  /** The saved project at this folder, when there is one. */
  project: SettingsProject | null;
};

/**
 * Folders inside the projects folder stay open to the app whether or not they
 * are listed, so only the ones outside it can really lose access.
 */
export function approvedFolders(
  folders: readonly string[],
  projects: readonly SettingsProject[],
  projectsRoot: string,
  query = "",
): { added: ApprovedFolder[]; managed: ApprovedFolder[] } {
  const byKey = new Map(projects.map((row) => [projectKey(row.path), row]));
  const root = projectsRoot.trim() ? `${projectKey(projectsRoot.trim())}/` : "";
  const added: ApprovedFolder[] = [];
  const managed: ApprovedFolder[] = [];
  for (const path of folders) {
    const key = projectKey(path);
    const project = byKey.get(key) ?? null;
    const name = project?.name || folderName(path);
    const hit = project ? settingsProjectHit(project, query) : projectMenuHit({ name, path }, query);
    if (!hit) continue;
    (root && key.startsWith(root) ? managed : added).push({ path, name, project });
  }
  const order = (a: ApprovedFolder, b: ApprovedFolder) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  return { added: added.sort(order), managed: managed.sort(order) };
}
