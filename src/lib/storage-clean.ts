import { nestGroupedProjects, type ProjectGroupRow } from "./all-projects.ts";
import { isGlobalCaptainHome } from "./captain-profile.ts";
import { folderName, projectKey } from "./project-rows.ts";
import {
  settingsProjectHit,
  settingsProjectLists,
  type SettingsProject,
  type SettingsProjectSource,
} from "./settings-projects.ts";
import { splitTotal, sumSplits, type StorageCloud, type StorageProject, type StorageSplit } from "./storage-cache.ts";
import type { CleanableFolder, CleanableKind } from "./tauri.ts";

export type StorageRow = SettingsProject & {
  /** Null until measured. */
  storage: StorageProject | null;
  /** A chat is working here or in this project's group, so its folders stay. */
  busy: boolean;
};

export const CLEAN_KINDS: readonly { id: CleanableKind; label: string; hint: string }[] = [
  { id: "deps", label: "Dependencies", hint: "node_modules and other installed packages" },
  { id: "rust", label: "Rust builds", hint: "Cargo target folders" },
  { id: "build", label: "Build output", hint: "dist, build, .next and other compiled output" },
  { id: "venv", label: "Python environments", hint: "Virtual environments such as .venv" },
  { id: "cache", label: "Caches", hint: "Tool caches such as .turbo, .gradle and __pycache__" },
];

export const STORAGE_SORTS = [
  { id: "size", label: "Largest" },
  { id: "savings", label: "Most to free" },
  { id: "recent", label: "Recent" },
  { id: "name", label: "Name" },
] as const;

export type StorageSort = (typeof STORAGE_SORTS)[number]["id"];

/**
 * The projects the Projects settings list, with their sizes.
 * Before the sidebar has loaded, the measured projects stand in for it.
 */
export function storageLists(
  sources: readonly SettingsProjectSource[],
  local: readonly StorageProject[],
  cloud: readonly StorageCloud[],
  {
    groups = [],
    worktreeChats,
    running,
  }: {
    groups?: readonly ProjectGroupRow[];
    worktreeChats?: (path: string) => readonly { id?: string; kind?: string | null; parent_id?: string | null; archived?: boolean; updated_at?: string }[];
    running?: (id: string) => boolean;
  } = {},
): { local: StorageRow[]; cloud: StorageRow[] } {
  const measured = new Map(local.map((row) => [projectKey(row.path), row]));
  const mounts = new Map(cloud.filter((row) => row.mount).map((row) => [projectKey(row.mount!), row]));
  const linked = new Set(local.flatMap((row) => row.worktrees.map((tree) => projectKey(tree.path))));

  let list: SettingsProjectSource[];
  if (sources.length) {
    list = sources.filter((row) => !linked.has(projectKey(row.path)));
  } else {
    list = [
      ...local.filter((row) => !mounts.has(projectKey(row.path)) && !isGlobalCaptainHome(row.path)),
      ...cloud.map((row) => ({
        name: row.name,
        path: row.mount || row.id,
        remote: true,
        server: { host: row.host, remotePath: row.path },
      })),
    ];
  }
  const byKey = new Map(list.map((row) => [projectKey(row.path), row]));
  const chatsOf = (path: string) => [
    ...(byKey.get(projectKey(path))?.conversations ?? []),
    ...(measured.get(projectKey(path))?.worktrees ?? []).flatMap((tree) => worktreeChats?.(tree.path) ?? []),
  ];
  const lists = settingsProjectLists(list, {
    worktrees: (path) => {
      const trees = measured.get(projectKey(path))?.worktrees ?? [];
      return trees.length
        ? { branches: trees.map((tree) => tree.branch), chats: trees.flatMap((tree) => worktreeChats?.(tree.path) ?? []) }
        : null;
    },
    running,
  });
  // Subagents and other hidden chats build in the same folders.
  const working = (path: string) => Boolean(running) && chatsOf(path).some((chat) => chat.id && running!(chat.id));
  const busyGroups = new Set(
    groups.filter((group) => working(group.path)).flatMap((group) => group.members.map((m) => projectKey(m.path))),
  );
  const cached = sources.length === 0;
  const cloudById = new Map(cloud.map((row) => [projectKey(row.mount || row.id), row]));
  return {
    local: lists.local.map((row) => {
      const key = projectKey(row.path);
      const storage = measured.get(key) ?? null;
      return {
        ...row,
        chats: cached ? (storage?.chats ?? 0) : row.chats,
        storage,
        busy: busyGroups.has(key) || working(row.path),
      };
    }),
    cloud: lists.cloud.map((row) => ({
      ...row,
      chats: cached ? (cloudById.get(projectKey(row.path))?.chats ?? 0) : row.chats,
      storage: null,
      busy: false,
    })),
  };
}

export type StorageTotals = {
  bytes: number | null;
  split: StorageSplit | null;
  chats: number;
  /** What cleaning would free. */
  savings: number;
};

export function cleanableOf(row: StorageRow, skip: ReadonlySet<CleanableKind>): CleanableFolder[] {
  return (row.storage?.cleanable ?? []).filter((folder) => !skip.has(folder.kind));
}

export function folderBytes(folders: readonly CleanableFolder[]): number {
  return folders.reduce((sum, folder) => sum + folder.bytes, 0);
}

/** Whether this project can be picked for cleaning. */
export function canClean(row: StorageRow, skip: ReadonlySet<CleanableKind>): boolean {
  return !row.busy && !row.missing && cleanableOf(row, skip).length > 0;
}

export function storageTotals(rows: readonly StorageRow[], skip: ReadonlySet<CleanableKind>): StorageTotals {
  const measured = rows.flatMap((row) => (row.storage ? [row.storage] : []));
  const sized = measured.filter((row) => row.bytes != null);
  return {
    bytes: sized.length ? sized.reduce((sum, row) => sum + (row.bytes ?? 0), 0) : null,
    split: sumSplits(measured),
    chats: rows.reduce((sum, row) => sum + row.chats, 0),
    savings: rows.reduce((sum, row) => sum + folderBytes(cleanableOf(row, skip)), 0),
  };
}

export type StorageItem = {
  row: StorageRow;
  depth: number;
  /** On a group's row: every member, shown or not. */
  members?: StorageRow[];
  /** On a group's row: the members the search leaves. */
  shown?: StorageRow[];
  totals: StorageTotals;
};

const byName = (a: StorageRow, b: StorageRow) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

/** Same nesting and search as the Projects settings. A group sorts and counts as the sum of its members. */
export function arrangeStorage(
  rows: readonly StorageRow[],
  {
    query = "",
    sort = "size",
    groups = [],
    skip = new Set<CleanableKind>(),
  }: { query?: string; sort?: StorageSort; groups?: readonly ProjectGroupRow[]; skip?: ReadonlySet<CleanableKind> } = {},
): StorageItem[] {
  const listed = new Set(rows.map((row) => projectKey(row.path)));
  const present = groups.filter((group) => listed.has(projectKey(group.path)));
  const groupKeys = new Set(present.map((group) => projectKey(group.path)));
  const { top, byGroup } = nestGroupedProjects([...rows], present);

  const entry = (row: StorageRow, members: StorageRow[]) => {
    const all = [row, ...members];
    return {
      row,
      members,
      totals: storageTotals(all, skip),
      activeAt: Math.max(...all.map((item) => item.activeAt)),
    };
  };
  type Entry = ReturnType<typeof entry>;
  const order = (a: Entry, b: Entry) => {
    if (sort === "size" && a.totals.bytes !== b.totals.bytes) return (b.totals.bytes ?? -1) - (a.totals.bytes ?? -1);
    if (sort === "savings" && a.totals.savings !== b.totals.savings) return b.totals.savings - a.totals.savings;
    if (sort === "savings" && a.totals.bytes !== b.totals.bytes) return (b.totals.bytes ?? -1) - (a.totals.bytes ?? -1);
    if (sort === "recent" && a.activeAt !== b.activeAt) return b.activeAt - a.activeAt;
    return byName(a.row, b.row);
  };

  const out: StorageItem[] = [];
  const entries = top.map((row) => entry(row, byGroup.get(projectKey(row.path)) ?? [])).sort(order);
  for (const { row, members, totals } of entries) {
    const hit = settingsProjectHit(row, query);
    const children = members.filter((member) => hit || settingsProjectHit(member, query)).map((member) => entry(member, []));
    if (!hit && !children.length) continue;
    // "Recent" and "Name" keep the stored member order, as the Projects settings do.
    if (sort === "size" || sort === "savings") children.sort(order);
    if (groupKeys.has(projectKey(row.path))) {
      out.push({ row, depth: 0, members, shown: children.map((child) => child.row), totals });
    } else {
      out.push({ row, depth: 0, totals });
    }
    for (const child of children) out.push({ row: child.row, depth: 1, totals: child.totals });
  }
  return out;
}

export type PickState = "none" | "some" | "all";

/** Projects under these items that can be picked. */
export function pickable(rows: readonly StorageRow[], skip: ReadonlySet<CleanableKind>): string[] {
  return rows.filter((row) => canClean(row, skip)).map((row) => projectKey(row.path));
}

export function pickState(keys: readonly string[], picked: ReadonlySet<string>): PickState {
  const on = keys.filter((key) => picked.has(key)).length;
  return on === 0 ? "none" : on === keys.length ? "all" : "some";
}

/** Picks all of `keys`, or drops them when all were picked. */
export function togglePicked(picked: ReadonlySet<string>, keys: readonly string[]): Set<string> {
  const next = new Set(picked);
  const drop = pickState(keys, picked) === "all";
  for (const key of keys) {
    if (drop) next.delete(key);
    else next.add(key);
  }
  return next;
}

export type CleanJob = { path: string; name: string; folders: CleanableFolder[]; bytes: number };
export type CleanPlan = { jobs: CleanJob[]; bytes: number; folders: number };

/** What cleaning the picked projects removes, largest first. */
export function cleanPlan(
  rows: readonly StorageRow[],
  picked: ReadonlySet<string>,
  skip: ReadonlySet<CleanableKind>,
): CleanPlan {
  const chosen = rows.filter((row) => picked.has(projectKey(row.path)) && canClean(row, skip));
  const jobs = chosen
    .map((row) => {
      const folders = cleanableOf(row, skip);
      return { path: row.path, name: row.name, folders, bytes: folderBytes(folders) };
    })
    .sort((a, b) => b.bytes - a.bytes);
  return {
    jobs,
    bytes: jobs.reduce((sum, job) => sum + job.bytes, 0),
    folders: jobs.reduce((sum, job) => sum + job.folders.length, 0),
  };
}

/** Bytes per kind over every project, in the fixed order, without empty kinds. */
export function savingsByKind(rows: readonly StorageRow[]): { id: CleanableKind; label: string; hint: string; bytes: number }[] {
  const sums = new Map<CleanableKind, number>();
  for (const row of rows) {
    for (const folder of row.storage?.cleanable ?? []) sums.set(folder.kind, (sums.get(folder.kind) ?? 0) + folder.bytes);
  }
  return CLEAN_KINDS.filter((kind) => sums.get(kind.id)).map((kind) => ({ ...kind, bytes: sums.get(kind.id)! }));
}

export function worktreeLabel(storage: StorageProject | null, worktree: string): string {
  const key = projectKey(worktree);
  return storage?.worktrees.find((tree) => projectKey(tree.path) === key)?.branch ?? folderName(worktree);
}

/** Share of the whole, 0–100. */
export function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0;
}

export function appBytes(split: StorageSplit | null): number | null {
  return split ? splitTotal(split).app : null;
}
