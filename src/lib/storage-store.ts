import { isGlobalCaptainHome } from "./captain-profile";
import { folderName, projectKey } from "./project-rows";
import { createStorageCache } from "./storage-cache";
import { lastActivity, startStorageSchedule } from "./storage-schedule";
import * as api from "./tauri";
import { publishedWorktreeChats } from "./worktree";

const remoteMounts = new Set<string>();

/** The app's one set of storage figures, shared by the Storage page and background checks. */
export const storageCache = createStorageCache({
  listProjects: api.listProjects,
  scan: api.scanProjectStorage,
  cancel: api.cancelStorageScan,
  async activity() {
    const [projects, remotes] = await Promise.all([api.sidebarSnapshot(), api.listRemoteProjects().catch(() => [])]);
    for (const remote of remotes) remoteMounts.add(projectKey(remote.mount_path));
    const out = new Map<string, number>();
    const note = (path: string, chats: api.ConversationSummary[]) => {
      const key = projectKey(path);
      out.set(key, Math.max(out.get(key) ?? 0, lastActivity(chats)));
    };
    for (const project of projects) {
      if (project.remote) remoteMounts.add(projectKey(project.path));
      note(project.path, project.conversations);
    }
    for (const [path, chats] of Object.entries(publishedWorktreeChats())) note(path, chats);
    return out;
  },
  skipInBackground: (path) => isGlobalCaptainHome(path) || remoteMounts.has(projectKey(path)),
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

export function startStorageChecks(): () => void {
  return startStorageSchedule((stopped) => storageCache.background(stopped));
}
