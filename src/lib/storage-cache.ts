import { folderName, projectKey } from "./project-rows.ts";
import type { CleanableFolder, CleanReport, FolderSuggestion, GitWorktree, ProjectRemoval } from "./tauri.ts";

export type StorageProject = {
  name: string;
  path: string;
  /** Everything the project takes: repo data plus TwanAgent data. */
  bytes: number | null;
  /** How `bytes` splits. Absent on a result saved before the split existed. */
  split?: StorageSplit;
  chats: number | null;
  worktrees: { path: string; branch: string; bytes: number | null }[];
  /** Generated folders that can be removed. Absent until they were looked for. */
  cleanable?: CleanableFolder[];
};

/** The row right after a cleanup, before it is measured again. */
function afterClean<T extends StorageProject>(row: T, report: CleanReport): T {
  const gone = new Set(report.removed);
  const folders = row.cleanable ?? [];
  const perTree = new Map<string, number>();
  for (const folder of folders) {
    if (!folder.worktree || !gone.has(folder.path)) continue;
    const key = projectKey(folder.worktree);
    perTree.set(key, (perTree.get(key) ?? 0) + folder.bytes);
  }
  const less = (bytes: number | null, by: number) => (bytes == null ? null : Math.max(0, bytes - by));
  return {
    ...row,
    bytes: less(row.bytes, report.freed),
    ...(row.split ? { split: { ...row.split, repo: Math.max(0, row.split.repo - report.freed) } } : {}),
    worktrees: row.worktrees.map((tree) => ({ ...tree, bytes: less(tree.bytes, perTree.get(projectKey(tree.path)) ?? 0) })),
    cleanable: folders.filter((folder) => !gone.has(folder.path)),
  };
}

export type StorageSplit = {
  /** Project files, worktrees, and git history. */
  repo: number;
  chatData: number;
  attachments: number;
};

export function splitTotal(split: StorageSplit): { repo: number; app: number; total: number } {
  const app = split.chatData + split.attachments;
  return { repo: split.repo, app, total: split.repo + app };
}

/** The sum over every project that has a split. Null when none has. */
export function sumSplits(rows: readonly StorageProject[]): StorageSplit | null {
  let sum: StorageSplit | null = null;
  for (const { split } of rows) {
    if (!split) continue;
    sum ??= { repo: 0, chatData: 0, attachments: 0 };
    sum.repo += split.repo;
    sum.chatData += split.chatData;
    sum.attachments += split.attachments;
  }
  return sum;
}

function splitOf(size: ProjectRemoval): StorageSplit {
  const { breakdown } = size;
  return breakdown
    ? { repo: breakdown.repo, chatData: breakdown.chats, attachments: breakdown.attachments }
    : { repo: size.project + size.worktrees, chatData: size.app, attachments: 0 };
}

export type StorageCloud = {
  id: string;
  name: string;
  path: string;
  host: string;
  /** The local folder the sidebar lists it under. */
  mount?: string;
  chats: number | null;
};

/** Measuring a project walks its whole folder, so a result is reused for a day. */
export const STORAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STORAGE_KEY = "twanagent.storageCache.v1";
/** Projects measured at once. */
const PARALLEL = 3;

type KeyStore = Pick<Storage, "getItem" | "setItem">;
type Measured = StorageProject & { at: number };
type Saved = { local: Measured[] | null; cloud: StorageCloud[] | null };

export type StorageSource = {
  listProjects: () => Promise<FolderSuggestion[]>;
  listConversations: (path: string) => Promise<readonly unknown[]>;
  projectRemoval: (path: string) => Promise<ProjectRemoval>;
  gitWorktrees: (path: string) => Promise<GitWorktree[]>;
  loadCloud: () => Promise<StorageCloud[]>;
  scanCleanable?: (path: string) => Promise<CleanableFolder[]>;
};

export type StorageSnapshot = {
  /** Null until the first result. */
  local: StorageProject[] | null;
  cloud: StorageCloud[] | null;
  /** When the oldest size shown was measured. */
  measuredAt: number | null;
  measuring: boolean;
};

function browserStore(): KeyStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function isMeasured(row: Measured): boolean {
  return (
    Boolean(row) &&
    typeof row.path === "string" &&
    typeof row.name === "string" &&
    typeof row.at === "number" &&
    Array.isArray(row.worktrees)
  );
}

function read(store: KeyStore | null): Saved {
  try {
    const raw = JSON.parse(store?.getItem(STORAGE_KEY) ?? "null") as Partial<Saved> | null;
    return {
      local: Array.isArray(raw?.local) ? raw.local.filter(isMeasured) : null,
      cloud: Array.isArray(raw?.cloud) ? raw.cloud : null,
    };
  } catch {
    return { local: null, cloud: null };
  }
}

function write(store: KeyStore | null, saved: Saved): void {
  try {
    store?.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Without room to save, the values last until the app quits.
  }
}

/** The project's folders changed. Its size stays on screen but is measured again on the next visit. */
export function expireStoredSize(paths: string[], store: KeyStore | null = browserStore()): void {
  const saved = read(store);
  if (!saved.local) return;
  const keys = new Set(paths.map(projectKey));
  let hit = false;
  const local = saved.local.map((row) => {
    if (!keys.has(projectKey(row.path)) && !row.worktrees.some((tree) => keys.has(projectKey(tree.path)))) return row;
    hit = true;
    return { ...row, at: 0 };
  });
  if (hit) write(store, { ...saved, local });
}

/** Expires the project's saved size once a change to its folders went through. */
export function expiringStorage<T>(path: string, change: Promise<T>): Promise<T> {
  return change.then((done) => {
    expireStoredSize([path]);
    return done;
  });
}

const byName = <T extends { name: string }>(rows: T[]) => rows.sort((a, b) => a.name.localeCompare(b.name));

function visible(rows: Measured[] | null): { local: StorageProject[] | null; measuredAt: number | null } {
  if (!rows) return { local: null, measuredAt: null };
  // A linked worktree can also be saved as its own project. It belongs under the main checkout.
  const linked = new Set(rows.flatMap((row) => row.worktrees.map((tree) => projectKey(tree.path))));
  const kept = rows.filter((row) => !linked.has(projectKey(row.path)));
  const times = kept.map((row) => row.at).filter((at) => at > 0);
  return {
    local: byName(kept.map(({ at: _at, ...row }) => row)),
    measuredAt: times.length ? Math.min(...times) : null,
  };
}

export function createStorageCache(source: StorageSource, store: KeyStore | null = browserStore(), now = Date.now) {
  let saved = read(store);
  let snapshot: StorageSnapshot = { ...visible(saved.local), cloud: saved.cloud, measuring: false };
  const listeners = new Set<() => void>();
  let running: Promise<void> | null = null;
  let forced = false;

  const publish = (patch: Partial<StorageSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((cb) => cb());
  };
  const save = (patch: Partial<Saved>) => {
    // Keep expiries written elsewhere since this copy was read.
    const stored = patch.local ? null : read(store).local;
    saved = { ...saved, ...(stored ? { local: stored } : {}), ...patch };
    write(store, saved);
  };

  async function measure(project: FolderSuggestion, name: string, prev: Measured | undefined): Promise<Measured> {
    const [chats, size, cleanable] = await Promise.all([
      source.listConversations(project.path).then((rows) => rows.length).catch(() => null),
      source.projectRemoval(project.path).catch(() => null),
      // A failed scan is remembered as empty, so it does not rerun on every visit.
      source.scanCleanable ? source.scanCleanable(project.path).catch(() => [] as CleanableFolder[]) : undefined,
    ]);
    if (!size) {
      return prev
        ? { ...prev, name, path: project.path, chats: chats ?? prev.chats }
        : { name, path: project.path, bytes: null, chats, worktrees: [], at: now() };
    }
    const sizes = size.worktree_sizes ?? [];
    const listed = sizes.length ? await source.gitWorktrees(project.path).catch(() => []) : [];
    const branchFor = new Map(
      listed.map((row) => [projectKey(row.path), row.detached ? "detached" : row.branch?.trim() || folderName(row.path)]),
    );
    const split = splitOf(size);
    return {
      name,
      path: project.path,
      bytes: splitTotal(split).total,
      split,
      chats: chats ?? prev?.chats ?? null,
      worktrees: sizes.map((row) => ({
        path: row.path,
        branch: branchFor.get(projectKey(row.path)) || folderName(row.path),
        bytes: row.bytes,
      })),
      ...(cleanable ? { cleanable } : {}),
      at: now(),
    };
  }

  async function syncLocal(force: boolean): Promise<void> {
    let projects: FolderSuggestion[];
    try {
      projects = await source.listProjects();
    } catch {
      if (!snapshot.local) publish({ local: [] });
      return;
    }
    // Read again: another part of the app may have expired an entry.
    const known = new Map((read(store).local ?? saved.local ?? []).map((row) => [projectKey(row.path), row]));
    const due: { index: number; project: FolderSuggestion; name: string; prev?: Measured }[] = [];
    const rows: (Measured | undefined)[] = projects.map((project, index) => {
      const prev = known.get(projectKey(project.path));
      const name = project.name || folderName(project.path);
      const outdated =
        prev != null && prev.bytes != null && (!prev.split || (source.scanCleanable != null && !Array.isArray(prev.cleanable)));
      const age = prev?.at && !outdated ? now() - prev.at : Infinity;
      if (force || age < 0 || age >= STORAGE_MAX_AGE_MS) due.push({ index, project, name, prev });
      return prev && { ...prev, name, path: project.path };
    });
    const held = () => rows.filter((row): row is Measured => Boolean(row));
    if (saved.local) publish(visible(held()));
    if (due.length) {
      publish({ measuring: true });
      let next = 0;
      const worker = async () => {
        while (next < due.length) {
          const job = due[next++];
          rows[job.index] = await measure(job.project, job.name, job.prev);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, due.length) }, worker));
    }
    save({ local: held() });
    publish({ ...visible(saved.local), measuring: false });
  }

  function runLocal(force: boolean): Promise<void> {
    if (running && (forced || !force)) return running;
    forced = force;
    const run: Promise<void> = (running ?? Promise.resolve())
      .then(() => syncLocal(force))
      .finally(() => {
        if (running !== run) return;
        running = null;
        forced = false;
      });
    running = run;
    return run;
  }

  /** Show what a cleanup freed at once, then measure those projects again. */
  function cleaned(reports: { path: string; report: CleanReport }[]): Promise<void> {
    const byKey = new Map(reports.map(({ path, report }) => [projectKey(path), report]));
    const apply = () => {
      const rows = read(store).local ?? saved.local;
      if (!rows) return;
      const local = rows.map((row) => {
        const report = byKey.get(projectKey(row.path));
        return report ? { ...afterClean(row, report), at: 0 } : row;
      });
      save({ local });
      publish(visible(local));
    };
    // A scan in flight would write its older figures over this.
    forced = false;
    const run: Promise<void> = (running ?? Promise.resolve())
      .then(() => {
        apply();
        return syncLocal(false);
      })
      .finally(() => {
        if (running !== run) return;
        running = null;
        forced = false;
      });
    running = run;
    return run;
  }

  async function runCloud(): Promise<void> {
    try {
      const cloud = byName(await source.loadCloud());
      save({ cloud });
      publish({ cloud });
    } catch {
      if (!snapshot.cloud) publish({ cloud: [] });
    }
  }

  return {
    get: () => snapshot,
    cleaned,
    subscribe(cb: () => void) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    /** Catch up with added, removed, and stale projects. A scan outlives the view that asked for it. */
    async sync(force = false): Promise<void> {
      if (force) publish({ measuring: true });
      await Promise.all([
        runLocal(force).finally(() => {
          if (!running && snapshot.measuring) publish({ measuring: false });
        }),
        runCloud(),
      ]);
    },
  };
}

export function measuredLabel(at: number | null, nowMs = Date.now()): string {
  if (at == null) return "";
  const min = Math.floor(Math.max(0, nowMs - at) / 60_000);
  if (min < 1) return "Updated just now";
  if (min < 60) return `Updated ${min}m ago`;
  const hr = Math.floor(min / 60);
  return hr < 24 ? `Updated ${hr}h ago` : `Updated ${Math.floor(hr / 24)}d ago`;
}
