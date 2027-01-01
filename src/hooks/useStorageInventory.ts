import { useEffect, useState, useSyncExternalStore } from "react";
import { bumpFileRefresh } from "../lib/file-structure";
import type { CleanJob } from "../lib/storage-clean";
import type { StorageSnapshot } from "../lib/storage-cache";
import { storageCache as cache } from "../lib/storage-store";
import * as api from "../lib/tauri";

const refresh = () => void cache.sync(true);
const refreshOne = (path: string, name?: string) => void cache.refresh(path, name);
const cancel = () => cache.cancel();

/** Saved storage figures at once, brought up to date in the background. */
export function useStorageInventory(): StorageSnapshot & {
  refresh: () => void;
  refreshOne: (path: string, name?: string) => void;
  cancel: () => void;
  /** Moves once a minute so ages stay current. */
  now: number;
} {
  const snapshot = useSyncExternalStore(cache.subscribe, cache.get, cache.get);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    void cache.sync();
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return { ...snapshot, refresh, refreshOne, cancel, now };
}

export type CleanPhase =
  | { phase: "idle" }
  | { phase: "cleaning"; done: number; total: number; current: string; freed: number }
  | { phase: "done"; freed: number; removed: number; failed: { name: string; path: string; error: string }[] };

// Kept outside the view, so leaving the page does not lose a cleanup in flight.
let cleanPhase: CleanPhase = { phase: "idle" };
const cleanListeners = new Set<() => void>();
const subscribeClean = (cb: () => void) => {
  cleanListeners.add(cb);
  return () => void cleanListeners.delete(cb);
};
const getClean = () => cleanPhase;
function setClean(next: CleanPhase) {
  cleanPhase = next;
  cleanListeners.forEach((cb) => cb());
}

/** Removes the planned folders one project at a time. `busy` is asked again before each project. */
async function startClean(jobs: CleanJob[], busy: (path: string) => boolean) {
  if (cleanPhase.phase === "cleaning" || !jobs.length) return;
  let any = false;
  const failed: { name: string; path: string; error: string }[] = [];
  let freed = 0;
  let removed = 0;
  for (const [done, job] of jobs.entries()) {
    setClean({ phase: "cleaning", done, total: jobs.length, current: job.name, freed });
    if (busy(job.path)) {
      failed.push({ name: job.name, path: job.path, error: "A chat started working here." });
      continue;
    }
    try {
      const report = await api.cleanProject(job.path, job.folders.map((folder) => folder.path));
      any = true;
      void cache.cleaned([{ path: job.path, report }]);
      freed += report.freed;
      removed += report.removed.length;
      failed.push(...report.failed.map((row) => ({ name: job.name, ...row })));
    } catch (err) {
      failed.push({ name: job.name, path: job.path, error: String(err) });
    }
  }
  if (any) bumpFileRefresh();
  setClean({ phase: "done", freed, removed, failed });
}

function dismissClean() {
  if (cleanPhase.phase === "done") setClean({ phase: "idle" });
}

export function useStorageCleaner() {
  const phase = useSyncExternalStore(subscribeClean, getClean, getClean);
  return { phase, start: startClean, dismiss: dismissClean };
}
