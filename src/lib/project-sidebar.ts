import { folderName, projectKey, type ProjectRow } from "./core.ts";
import { sameRemotePath } from "./remote-path.ts";
import type { ConversationSummary, Journey as JourneySummary } from "./tauri.ts";
import {
  isLocalCloudDraft,
  isSameProject,
  sameSidebarConversation,
  type ProjectChatGroup,
} from "./all-projects.ts";

function cloudChatsWithoutLocalDrafts(rows: ConversationSummary[]): ConversationSummary[] {
  return rows.filter((row) => !isLocalCloudDraft(row));
}

/**
 * A linked worktree is a child of its repo, not its own project.
 * The open workspace still points at that folder, so a live chat update must not
 * add it to the top of the sidebar while its conversation opens.
 */
export function isLinkedWorktreePath(path: string, worktrees: readonly { path: string; main?: boolean; bare?: boolean }[]): boolean {
  const key = projectKey(path);
  return worktrees.some((row) => !row.main && !row.bare && projectKey(row.path) === key);
}

/** Keep a project's in-memory chats on that project only after they have finished loading. */
export function applyLiveProjectChats(
  groups: ProjectChatGroup[],
  live: { workspace: string; conversations: ConversationSummary[] },
  loadedFor: string,
): ProjectChatGroup[] {
  if (!live.workspace || !isSameProject(loadedFor, live.workspace)) return groups;
  if (!groups.some((group) => isSameProject(group.path, live.workspace))) return groups;
  const patched = groups.map((group) => {
    if (!isSameProject(group.path, live.workspace)) return group;
    // The open project's live list can still be the local mount. Do not put an
    // empty "New chat" back onto a cloud project that already has its real chats.
    const conversations =
      group.remote && live.conversations.some(isLocalCloudDraft)
        ? cloudChatsWithoutLocalDrafts(live.conversations)
        : live.conversations;
    return { ...group, conversations, journeys: [] };
  });
  return patched;
}

/** True when two sidebar rows would paint the same card, including the relative-age timestamp. */
export function sameSidebarConversationList(a: ConversationSummary[], b: ConversationSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (!left || !right) return false;
    if (left !== right && (!sameSidebarConversation(left, right) || left.updated_at !== right.updated_at)) return false;
  }
  return true;
}

export function sameJourneyList(a: JourneySummary[], b: JourneySummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (!left || !right || left === right) continue;
    if (
      left.id !== right.id ||
      left.title !== right.title ||
      left.collapsed !== right.collapsed ||
      (left.color ?? "") !== (right.color ?? "") ||
      left.sort_order !== right.sort_order
    ) {
      return false;
    }
  }
  return true;
}

/** Put this project's chats on its own group and drop those ids from every other group. */
export function placeProjectChats(
  groups: ProjectChatGroup[],
  path: string,
  conversations: ConversationSummary[],
  journeys: JourneySummary[],
  /** The project these chats were loaded for. Empty means they match `path`. */
  loadedFor = "",
): ProjectChatGroup[] {
  if (loadedFor && !isSameProject(loadedFor, path)) return groups;
  if (!groups.some((group) => isSameProject(group.path, path))) return groups;
  const target = groups.find((group) => isSameProject(group.path, path));
  const shown =
    target?.remote && conversations.some(isLocalCloudDraft)
      ? cloudChatsWithoutLocalDrafts(conversations)
      : conversations;
  const own = new Set(shown.map((row) => row.id));
  const patched = groups.map((group) => {
    if (isSameProject(group.path, path)) {
      return { ...group, conversations: shown, journeys };
    }
    if (!own.size || !group.conversations.some((row) => own.has(row.id))) return group;
    return { ...group, conversations: group.conversations.filter((row) => !own.has(row.id)) };
  });
  return patched;
}

export type ProjectServerMark = NonNullable<ProjectChatGroup["server"]>;

/**
 * The cloud icon belongs to the project the lookup ran for.
 * A local project opened while that lookup is still in flight must not inherit it,
 * and a project that is no longer on a server must lose the mark.
 */
export function stampProjectServer(
  groups: ProjectChatGroup[],
  path: string,
  remote: ProjectServerMark | null,
  loadedFor: string,
): ProjectChatGroup[] {
  if (!path || !isSameProject(loadedFor, path)) return groups;
  let changed = false;
  const next = groups.map((group) => {
    if (!isSameProject(group.path, path)) return group;
    const server = remote ?? undefined;
    const isRemote = Boolean(remote);
    // `remote: undefined` still paints no icon, but it is not a finished answer.
    // A local lookup stores `false` so a later pass cannot put the cloud icon back.
    if (group.remote === isRemote && sameProjectServer(group.server, server)) return group;
    changed = true;
    return { ...group, remote: isRemote, server };
  });
  return changed ? next : groups;
}

/**
 * Keep the open project's chats and cloud mark in step with the window.
 * An empty conversation list is the gap between two projects, so it must not
 * replace chats already on screen. The server stamp is independent of that:
 * a cloud project with no chats still needs its machine on the hover card.
 *
 * A new chat can land before that replace is allowed. Add only the ids this
 * session just created. Copying the whole live list would put the previous
 * project's chats on the folder being opened.
 */
export function insertExpectedChats(
  groups: ProjectChatGroup[],
  path: string,
  conversations: readonly ConversationSummary[],
): ProjectChatGroup[] {
  if (!path || !conversations.length || expectedChats.size === 0) return groups;
  const fresh = conversations.filter((row) => row.id && expectedChats.has(row.id));
  if (!fresh.length) return groups;
  let next = groups;
  for (let i = fresh.length - 1; i >= 0; i -= 1) {
    const placed = prependChatInGroups(next, path, fresh[i]);
    if (placed !== next) next = placed;
  }
  return next;
}

export function syncOpenProjectSidebar(
  groups: ProjectChatGroup[],
  path: string,
  conversations: ConversationSummary[],
  remote: ProjectServerMark | null,
  chatsLoadedFor: string,
  remoteLoadedFor: string,
): ProjectChatGroup[] {
  const replaced =
    path && isSameProject(chatsLoadedFor, path) && conversations.length > 0
      ? placeProjectChats(groups, path, conversations, [], chatsLoadedFor)
      : groups;
  const placed = insertExpectedChats(replaced, path, conversations);
  return stampProjectServer(placed, path, remote, remoteLoadedFor);
}

function sameProviders(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

function sameProjectServer(
  a: ProjectServerMark | undefined,
  b: ProjectServerMark | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.machineName === b.machineName &&
    a.host === b.host &&
    a.user === b.user &&
    a.port === b.port &&
    sameRemotePath(a.remotePath, b.remotePath) &&
    a.online === b.online &&
    sameProviders(a.providers, b.providers)
  );
}

/** Two projects can reuse a chat id. The sidebar chip is keyed by both. */
export function sidebarTodoKey(path: string, id: string): string {
  return `${projectKey(path)}\t${id}`;
}

/**
 * Sidebar row for a chat that is being opened.
 * The live list belongs to the open project. A chat in another project is not
 * in that list, and a reused id there must not keep the composer on the project
 * being left.
 */
export function conversationForOpen<T extends { id: string }>(
  id: string,
  path: string,
  currentPath: string,
  current: readonly T[] | null | undefined,
  groups: readonly { path: string; conversations?: readonly T[] | null }[] | null | undefined,
): T | undefined {
  if (!id) return undefined;
  if (!path || isSameProject(path, currentPath)) return current?.find((row) => row.id === id);
  return groups?.find((group) => isSameProject(group.path, path))?.conversations?.find((row) => row.id === id);
}

/** A chat created elsewhere, placed above that project's list. An existing id stays put. */
export function prependProjectChat(rows: ConversationSummary[], chat: ConversationSummary): ConversationSummary[] {
  if (!chat.id || rows.some((row) => row.id === chat.id)) return rows;
  return [chat, ...rows];
}

/**
 * A chat that exists in memory before a project list reload can see it.
 * The reload must keep these. Every other missing row is a chat that moved
 * or was deleted, and putting it back is what paints the wrong project.
 */
const expectedChats = new Set<string>();

export function expectSidebarChat(id: string) {
  const clean = id.trim();
  if (clean) expectedChats.add(clean);
}

export function forgetSidebarChat(id: string) {
  expectedChats.delete(id);
}

export function sidebarChatExpected(id: string): boolean {
  return expectedChats.has(id);
}

/** Chats this session just created that the latest list has not returned yet. */
export function unlistedSidebarChats<T extends { id: string; title?: string }>(
  live: readonly T[],
  listedIds: ReadonlySet<string>,
  deleted: ReadonlySet<string>,
  /** A cloud list can omit a chat that only exists in memory. Keep every one of those. */
  keepAll = false,
): T[] {
  return live.filter((row) => {
    if (!row.id || listedIds.has(row.id) || deleted.has(row.id)) return false;
    if (!keepAll && !expectedChats.has(row.id)) return false;
    return !isLocalCloudDraft(row);
  });
}

export function prependChatInGroups(
  groups: ProjectChatGroup[],
  path: string,
  chat: ConversationSummary,
): ProjectChatGroup[] {
  const key = projectKey(path);
  const idx = groups.findIndex((group) => projectKey(group.path) === key);
  if (idx < 0) return groups;
  const conversations = prependProjectChat(groups[idx].conversations ?? [], chat);
  if (conversations === groups[idx].conversations) return groups;
  const next = groups.slice();
  next[idx] = { ...next[idx], conversations };
  return next;
}

/** Replace one project's chats. A folder that is not a project, such as a linked checkout, is left alone. */
export function patchProjectConversations(
  groups: ProjectChatGroup[],
  path: string,
  conversations: ConversationSummary[],
): ProjectChatGroup[] {
  const idx = groups.findIndex((group) => isSameProject(group.path, path));
  if (idx < 0) return groups;
  if (groups[idx]?.conversations === conversations) return groups;
  const next = groups.slice();
  next[idx] = { ...next[idx], conversations };
  return next;
}

export function upsertProjectGroup(
  groups: ProjectChatGroup[],
  path: string,
  patch: Partial<ProjectChatGroup>,
): ProjectChatGroup[] {
  const key = projectKey(path);
  const idx = groups.findIndex((group) => projectKey(group.path) === key);
  if (idx < 0) {
    const fresh: ProjectChatGroup = {
      name: patch.name || folderName(path),
      path,
      remote: patch.remote,
      server: patch.server,
      conversations: patch.conversations ?? [],
      journeys: patch.journeys ?? [],
    };
    // A project opened for the first time leads the list, matching the stored sort.
    return [fresh, ...groups];
  }
  const next = groups.slice();
  next[idx] = { ...next[idx], ...patch };
  return next;
}

/**
 * Give a row added this session the name and server saved for it. A cloud project's
 * folder is an id, so the folder name is never what it should be called.
 * A row removed in the meantime stays removed.
 */
export function adoptSavedProject(
  groups: ProjectChatGroup[],
  path: string,
  saved: readonly ProjectRow[],
  remotes: readonly RemoteMount[],
  machines: readonly RemoteMachine[],
): ProjectChatGroup[] {
  const idx = groups.findIndex((group) => isSameProject(group.path, path));
  if (idx < 0) return groups;
  const group = groups[idx];
  const mount = remotes.find((row) => isSameProject(row.mount_path, path));
  const name = saved.find((row) => isSameProject(row.path, path))?.name.trim() || mount?.name?.trim() || group.name;
  const [marked] = withRemoteServers([group], remotes, machines);
  if (marked === group && name === group.name) return groups;
  const next = groups.slice();
  next[idx] = { ...marked, name };
  return next;
}

export function isProjectCollapsed(keys: string[], path: string): boolean {
  const key = projectKey(path);
  return keys.some((item) => projectKey(item) === key);
}

export function toggleCollapsedProject(keys: string[], path: string): string[] {
  const key = projectKey(path);
  const normalized = keys.map(projectKey);
  if (normalized.includes(key)) return normalized.filter((item) => item !== key);
  return [...normalized, key];
}

export function expandCollapsedProject(keys: string[], path: string): string[] {
  const key = projectKey(path);
  return keys.map(projectKey).filter((item) => item !== key);
}

/** Move one project in front of another. Same path, or a path that is not in the list, leaves the array alone. */
export function moveProjectGroup(groups: ProjectChatGroup[], fromPath: string, toPath: string): ProjectChatGroup[] {
  if (isSameProject(fromPath, toPath)) return groups;
  const from = groups.findIndex((group) => isSameProject(group.path, fromPath));
  const to = groups.findIndex((group) => isSameProject(group.path, toPath));
  if (from < 0 || to < 0) return groups;
  const next = groups.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function removeProjectGroup(groups: ProjectChatGroup[], path: string): ProjectChatGroup[] {
  const key = projectKey(path);
  return groups.filter((group) => projectKey(group.path) !== key);
}

/** Keep a project's chats when its folder moves. The same list comes back when the path is already there. */
export function relocateProjectGroup(
  groups: ProjectChatGroup[],
  from: string,
  next: { path: string; name?: string },
): ProjectChatGroup[] {
  if (!next.path || isSameProject(from, next.path)) {
    return groups.map((group) => (isSameProject(group.path, from) ? { ...group, missing: false } : group));
  }
  const index = groups.findIndex((group) => isSameProject(group.path, from));
  if (index < 0) return groups;
  const current = groups[index];
  if (!current) return groups;
  const copy = groups.slice();
  copy[index] = {
    ...current,
    path: next.path,
    name: next.name?.trim() || current.name,
    missing: false,
  };
  return copy;
}

export function isAppProject(path: string, projectsRoot: string): boolean {
  if (!path || !projectsRoot) return false;
  const folder = projectKey(path);
  const root = projectKey(projectsRoot);
  if (folder === root || !folder.startsWith(`${root}/`)) return false;
  const rest = folder.slice(root.length + 1);
  return Boolean(rest) && !rest.includes("/");
}

type RemoteMount = { mount_path: string; remote_path: string; machine_id: string; name?: string };
type RemoteMachine = { id: string; name: string; host: string; user: string; port: number };

/**
 * A cloud project's files live on the mount. The machine row is local, so the
 * sidebar can show the server icon before any SSH login finishes.
 * A mark already stored for that host keeps its online flag.
 */
export function withRemoteServers<T extends ProjectRow>(
  rows: readonly T[],
  remotes: readonly RemoteMount[],
  machines: readonly RemoteMachine[],
): T[] {
  const byId = new Map(machines.map((row) => [row.id, row]));
  return rows.map((row) => {
    const remote = remotes.find((item) => projectKey(item.mount_path) === projectKey(row.path));
    if (!remote) return row;
    const machine = byId.get(remote.machine_id);
    const host = machine?.host.trim() ?? "";
    if (!host) return { ...row, remote: true, missing: false };
    const port = machine && machine.port > 0 ? machine.port : 22;
    const previous = row.server;
    const sameHost = previous?.host.trim().toLowerCase() === host.toLowerCase() && previous.port === port;
    return {
      ...row,
      remote: true,
      missing: false,
      server: {
        machineName: machine?.name.trim() || remote.name?.trim() || host,
        host,
        user: machine?.user ?? "",
        port,
        remotePath: remote.remote_path,
        online: sameHost ? previous.online : true,
        providers: previous?.providers,
      },
    };
  });
}

/**
 * Copy a fresh folder check onto the sidebar rows.
 * A path the check does not know stays as it is, so a project opened during the
 * check is not marked missing just because this list was already in flight.
 */
export function applyProjectPresence<T extends { path: string; missing?: boolean }>(
  groups: readonly T[],
  rows: readonly { path: string; missing?: boolean }[],
): T[] {
  if (!groups.length || !rows.length) return groups as T[];
  const byPath = new Map(rows.map((row) => [projectKey(row.path), Boolean(row.missing)]));
  let changed = false;
  const next = groups.map((group) => {
    const missing = byPath.get(projectKey(group.path));
    if (missing === undefined || Boolean(group.missing) === missing) return group;
    changed = true;
    return { ...group, missing };
  });
  return changed ? next : (groups as T[]);
}

/** Saved projects, including folders outside the default projects directory. Duplicate paths collapse. */
export function sidebarProjects(fromDisk: ProjectRow[], _projectsRoot = ""): ProjectRow[] {
  const seen = new Set<string>();
  const out: ProjectRow[] = [];
  for (const row of fromDisk) {
    if (!row.path.trim()) continue;
    const key = projectKey(row.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
