import { useEffect, useSyncExternalStore } from "react";
import { folderName } from "../lib/core";
import { bumpFileRefresh } from "../lib/file-structure";
import type { CleanJob } from "../lib/storage-clean";
import { createStorageCache, type StorageSnapshot } from "../lib/storage-cache";
import * as api from "../lib/tauri";

const cache = createStorageCache({
  listProjects: api.listProjects,
  listConversations: api.listConversations,
  projectRemoval: api.projectStorage,
  gitWorktrees: api.gitWorktrees,
  scanCleanable: api.projectCleanable,
  async loadCloud() {
    const projects = await api.listRemoteProjects();
    const machines = await api.listMachines().catch(() => []);
    const hostFor = new Map(machines.map((machine) => [machine.id, machine.host]));
    return Promise.all(
      projects.map(async (project) => ({
        id: project.id,
        name: project.name || folderName(project.remote_path),
        path: project.remote_path,
        host: hostFor.get(project.machine_id) || "",
      mount: project.mount_path,
        chats: await api
          .hostedSidebarCached(project.mount_path)
          .then((cached) => cached.conversations.length)
          .catch(() => null),
      })),
    );
  },
});

const refresh = () => void cache.sync(true);

/** Saved storage figures at once, brought up to date in the background. */
export function useStorageInventory(): StorageSnapshot & { refresh: () => void } {
  const snapshot = useSyncExternalStore(cache.subscribe, cache.get, cache.get);
  useEffect(() => {
    void cache.sync();
  }, []);
  return { ...snapshot, refresh };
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
  const reports: { path: string; report: api.CleanReport }[] = [];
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
      reports.push({ path: job.path, report });
      freed += report.freed;
      removed += report.removed.length;
      failed.push(...report.failed.map((row) => ({ name: job.name, ...row })));
    } catch (err) {
      failed.push({ name: job.name, path: job.path, error: String(err) });
    }
  }
  if (reports.length) {
    void cache.cleaned(reports);
    bumpFileRefresh();
  }
  setClean({ phase: "done", freed, removed, failed });
}

function dismissClean() {
  if (cleanPhase.phase === "done") setClean({ phase: "idle" });
}

export function useStorageCleaner() {
  const phase = useSyncExternalStore(subscribeClean, getClean, getClean);
  return { phase, start: startClean, dismiss: dismissClean };
}
