import { folderName, projectKey } from "./project-rows.ts";
import { dueReason, STORAGE_PAUSE_MS, type DueReason } from "./storage-schedule.ts";
import type { CleanableFolder, CleanReport, FolderSuggestion, ProjectRemoval, ProjectStorageScan, StorageScanMode } from "./tauri.ts";

export { STORAGE_MAX_AGE_MS } from "./storage-schedule.ts";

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
  /** When the size was measured. Only on published rows. */
  measuredAt?: number;
};

/** The row after a cleanup. The removed folders' measured sizes come off the totals. */
function afterClean<T extends StorageProject>(row: T, report: CleanReport): T {
  const gone = new Set(report.removed);
  const folders = row.cleanable ?? [];
  const perTree = new Map<string, number>();
  let known = 0;
  let matched = false;
  for (const folder of folders) {
    if (!gone.has(folder.path)) continue;
    matched = true;
    known += folder.bytes;
    if (!folder.worktree) continue;
    const key = projectKey(folder.worktree);
    perTree.set(key, (perTree.get(key) ?? 0) + folder.bytes);
  }
  // The totals hold the measured sizes, so those are what leaves them.
  const freed = matched && !report.failed.length ? known : report.freed;
  const less = (bytes: number | null, by: number) => (bytes == null ? null : Math.max(0, bytes - by));
  return {
    ...row,
    bytes: less(row.bytes, freed),
    ...(row.split ? { split: { ...row.split, repo: Math.max(0, row.split.repo - freed) } } : {}),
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

const STORAGE_KEY = "twanagent.storageCache.v1";
/** Projects measured at once. Matches the limit on the Rust side. */
const PARALLEL = 2;
export const SCAN_CANCELLED = "storage scan cancelled";

type KeyStore = Pick<Storage, "getItem" | "setItem">;
/** `stale` marks a size whose folders changed since. */
type Measured = StorageProject & { at: number; stale?: boolean };
type Saved = { local: Measured[] | null; cloud: StorageCloud[] | null };

export type StorageSource = {
  listProjects: () => Promise<FolderSuggestion[]>;
  scan: (path: string, mode: StorageScanMode) => Promise<ProjectStorageScan>;
  cancel?: (path?: string) => Promise<unknown>;
  /** Last activity per project key, in milliseconds. */
  activity?: () => Promise<ReadonlyMap<string, number>>;
  /** Projects background checks leave alone. */
  skipInBackground?: (path: string) => boolean;
  loadCloud: () => Promise<StorageCloud[]>;
};

export type StorageSnapshot = {
  /** Null until the first result. */
  local: StorageProject[] | null;
  cloud: StorageCloud[] | null;
  /** When the oldest size shown was measured. */
  measuredAt: number | null;
  /** Several projects are being measured for the page. */
  measuring: boolean;
  /** Keys of projects being measured or waiting for it. */
  scanning: ReadonlySet<string>;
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
    return { ...row, stale: true };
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
    local: byName(kept.map(({ at, stale: _stale, ...row }) => (at > 0 && row.bytes != null ? { ...row, measuredAt: at } : row))),
    measuredAt: times.length ? Math.min(...times) : null,
  };
}

const RANK: Record<StorageScanMode, number> = { background: 0, auto: 1, force: 2 };
const ORDER: Record<DueReason, number> = { missing: 0, changed: 1, active: 2, old: 3 };

type Job = { path: string; name: string };
type Due = Job & { was: number | undefined };
type Flight = { mode: StorageScanMode; done: Promise<void> };

export function createStorageCache(
  source: StorageSource,
  store: KeyStore | null = browserStore(),
  now = Date.now,
  pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  let saved = read(store);
  let snapshot: StorageSnapshot = { ...visible(saved.local), cloud: saved.cloud, measuring: false, scanning: new Set() };
  const listeners = new Set<() => void>();
  let running: Promise<void> | null = null;
  let forced = false;
  let stops = 0;
  const flights = new Map<string, Flight>();
  const queued = new Set<string>();
  /** Bumped when a cleanup makes an in-flight result worthless. */
  const epochs = new Map<string, number>();

  const publish = (patch: Partial<StorageSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((cb) => cb());
  };
  const publishScanning = () => publish({ scanning: new Set([...queued, ...flights.keys()]) });
  // Read again each time: another part of the app may have expired an entry.
  const latest = () => read(store).local ?? saved.local;
  const find = (key: string) => latest()?.find((row) => projectKey(row.path) === key);
  const save = (patch: Partial<Saved>) => {
    saved = { ...saved, local: latest(), ...patch };
    write(store, saved);
  };
  const commit = (local: Measured[]) => {
    save({ local });
    publish(visible(local));
  };
  const put = (row: Measured) => {
    const key = projectKey(row.path);
    const rows = latest() ?? [];
    commit(rows.some((r) => projectKey(r.path) === key) ? rows.map((r) => (projectKey(r.path) === key ? row : r)) : [...rows, row]);
  };

  function toRow({ path, name }: Job, scan: ProjectStorageScan, prev: Measured | undefined): Measured {
    const branchFor = new Map(
      scan.branches.map((row) => [projectKey(row.path), row.detached ? "detached" : row.branch?.trim() || folderName(row.path)]),
    );
    const split = splitOf(scan.size);
    return {
      name,
      path,
      bytes: splitTotal(split).total,
      split,
      chats: scan.chats ?? prev?.chats ?? null,
      worktrees: (scan.size.worktree_sizes ?? []).map((row) => ({
        path: row.path,
        branch: branchFor.get(projectKey(row.path)) || folderName(row.path),
        bytes: row.bytes,
      })),
      cleanable: scan.cleanable ?? [],
      at: scan.measured_at > 0 ? Math.min(scan.measured_at, now()) : now(),
    };
  }

  async function measure(job: Job, mode: StorageScanMode): Promise<void> {
    const key = projectKey(job.path);
    const epoch = epochs.get(key) ?? 0;
    const wasStale = Boolean(find(key)?.stale);
    let scan: ProjectStorageScan | null = null;
    try {
      scan = await source.scan(job.path, mode);
    } catch (err) {
      if (String(err).includes(SCAN_CANCELLED)) return;
      // Leave it for the page to try.
      if (mode === "background" && String(err).includes("too broad")) return;
    }
    if ((epochs.get(key) ?? 0) !== epoch) return;
    const prev = find(key);
    if (!scan) {
      if (!prev) put({ name: job.name, path: job.path, bytes: null, chats: null, worktrees: [], at: now() });
      else if (prev.bytes == null) put({ ...prev, name: job.name, at: now() });
      return;
    }
    const row = toRow(job, scan, prev);
    // Folders changed while this scan ran.
    put(prev?.stale && !wasStale ? { ...row, stale: true } : row);
  }

  /** One scan per project. A stronger request joins or follows a weaker one. */
  function scanOne(job: Job, mode: StorageScanMode): Promise<void> {
    const key = projectKey(job.path);
    const current = flights.get(key);
    if (current && RANK[current.mode] >= RANK[mode]) return current.done;
    // Joining a background scan on the Rust side promotes it. A forced scan waits its turn.
    const start = current && mode === "force" && current.mode === "auto" ? current.done.then(() => measure(job, mode)) : measure(job, mode);
    const flight: Flight = {
      mode,
      done: start.finally(() => {
        if (flights.get(key) !== flight) return;
        flights.delete(key);
        publishScanning();
      }),
    };
    flights.set(key, flight);
    publishScanning();
    return flight.done;
  }

  /** Bring the saved list in line with the projects and return those due, most urgent first. */
  async function plan(force: boolean): Promise<Due[] | null> {
    let projects: FolderSuggestion[];
    try {
      projects = await source.listProjects();
    } catch {
      return null;
    }
    const activity = force || !source.activity ? new Map<string, number>() : await source.activity().catch(() => new Map<string, number>());
    const before = latest();
    const known = new Map((before ?? []).map((row) => [projectKey(row.path), row]));
    const rows: Measured[] = [];
    const due: (Due & { rank: number; activeAt: number })[] = [];
    for (const project of projects) {
      const key = projectKey(project.path);
      const prev = known.get(key);
      const name = project.name || folderName(project.path);
      if (prev) rows.push({ ...prev, name, path: project.path });
      const activeAt = Math.max(activity.get(key) ?? 0, ...(prev?.worktrees ?? []).map((tree) => activity.get(projectKey(tree.path)) ?? 0));
      const outdated = prev != null && prev.bytes != null && (!prev.split || !Array.isArray(prev.cleanable));
      const reason = dueReason(prev, { now: now(), activeAt, outdated });
      if (force || reason) due.push({ path: project.path, name, was: prev?.at, rank: reason ? ORDER[reason] : 9, activeAt });
    }
    if (before || !due.length) commit(rows);
    return due.sort((a, b) => a.rank - b.rank || b.activeAt - a.activeAt);
  }

  async function syncLocal(force: boolean): Promise<void> {
    const turn = stops;
    const due = await plan(force);
    if (!due) {
      if (!snapshot.local) publish({ local: [] });
      return;
    }
    if (due.length && turn === stops) {
      for (const job of due) queued.add(projectKey(job.path));
      publish({ measuring: true, scanning: new Set([...queued, ...flights.keys()]) });
      let next = 0;
      const worker = async () => {
        while (next < due.length && turn === stops) {
          const job = due[next++];
          queued.delete(projectKey(job.path));
          if (!force && find(projectKey(job.path))?.at !== job.was) continue;
          await scanOne(job, force ? "force" : "auto");
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, due.length) }, worker));
    }
    queued.clear();
    publish({ ...visible(latest() ?? []), measuring: false, scanning: new Set(flights.keys()) });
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

  /** Keep what a cleanup freed. Only a project where something failed is measured again. */
  async function cleaned(reports: { path: string; report: CleanReport }[]): Promise<void> {
    const byKey = new Map(reports.map(({ path, report }) => [projectKey(path), report]));
    for (const key of byKey.keys()) {
      epochs.set(key, (epochs.get(key) ?? 0) + 1);
      flights.delete(key);
    }
    publishScanning();
    const rows = latest();
    if (!rows) return;
    const again: Job[] = [];
    commit(
      rows.map((row) => {
        const report = byKey.get(projectKey(row.path));
        if (!report) return row;
        if (!report.failed.length) return afterClean(row, report);
        again.push(row);
        return { ...afterClean(row, report), stale: true };
      }),
    );
    for (const job of again) await scanOne(job, "auto");
  }

  /** One background pass: due projects, one at a time, stepping aside for the page. */
  async function background(stopped: () => boolean = () => false): Promise<void> {
    if (running) return;
    const turn = stops;
    const due = ((await plan(false)) ?? []).filter((job) => !source.skipInBackground?.(job.path));
    for (const [index, job] of due.entries()) {
      if (index) await pause(STORAGE_PAUSE_MS);
      while (running) await running;
      if (stopped() || turn !== stops) return;
      // The page may have measured it in the meantime.
      if (find(projectKey(job.path))?.at !== job.was) continue;
      await scanOne(job, "background");
    }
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
    background,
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
    /** Walk one project again in full. */
    refresh(path: string, name?: string): Promise<void> {
      const prev = find(projectKey(path));
      return scanOne({ path: prev?.path ?? path, name: prev?.name || name || folderName(path) }, "force");
    },
    /** Stop every scan. What was measured so far stays. */
    cancel(): void {
      stops++;
      queued.clear();
      publishScanning();
      void source.cancel?.().catch(() => undefined);
    },
  };
}

function ago(at: number, nowMs: number): string {
  const min = Math.floor(Math.max(0, nowMs - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return hr < 24 ? `${hr}h ago` : `${Math.floor(hr / 24)}d ago`;
}

export function measuredLabel(at: number | null, nowMs = Date.now()): string {
  return at == null ? "" : `Updated ${ago(at, nowMs)}`;
}

/** The age of one row's size. */
export function rowAgeLabel(at: number | null | undefined, nowMs = Date.now()): string {
  return at == null ? "" : `Measured ${ago(at, nowMs)}`;
}
