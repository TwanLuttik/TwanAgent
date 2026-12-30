import { useEffect, useSyncExternalStore } from "react";
import { folderName } from "../lib/core";
import { createStorageCache, type StorageSnapshot } from "../lib/storage-cache";
import * as api from "../lib/tauri";

const cache = createStorageCache({
  listProjects: api.listProjects,
  listConversations: api.listConversations,
  projectRemoval: api.projectStorage,
  gitWorktrees: api.gitWorktrees,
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
