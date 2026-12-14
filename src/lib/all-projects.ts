import { folderName, mergeProjectRows, projectKey, type ProjectRow } from "./core.ts";
import { formatRelativeAge } from "./relative-time.ts";
import type { ConversationSummary, Journey as JourneySummary } from "./tauri.ts";

export type ProjectSidebarData = {
  conversations: ConversationSummary[];
  journeys: JourneySummary[];
};

export type ProjectChatGroup = ProjectRow & ProjectSidebarData;

/**
 * Move one chat's sidebar clock to when that turn finished.
 * An older stamp, including the first prompt, is left behind. The same list
 * comes back when nothing changed.
 */
export function finishedSidebarTime<T extends { id: string; updated_at?: string }>(
  rows: readonly T[],
  id: string,
  at: string,
): T[] {
  const stamp = at.trim();
  const nextMs = Date.parse(stamp);
  if (!id || !Number.isFinite(nextMs)) return rows as T[];
  let changed = false;
  const next = rows.map((row) => {
    if (row.id !== id) return row;
    const prevMs = Date.parse(row.updated_at ?? "");
    if (Number.isFinite(prevMs) && prevMs >= nextMs) return row;
    changed = true;
    return { ...row, updated_at: stamp };
  });
  return changed ? next : (rows as T[]);
}

/** Manual keeps the stored place. Finished sorts by the last update, newest first. */
export type SidebarChatOrder = "manual" | "finished";

/**
 * Order the sidebar already has, or by when each chat was last updated.
 * Finished order is a view. It does not rewrite the stored place, so turning it off
 * puts every chat back where it was.
 */
export function orderSidebarChats<T extends { id: string; updated_at?: string }>(
  rows: T[],
  mode: SidebarChatOrder,
): T[] {
  if (mode !== "finished" || rows.length < 2) return rows;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const left = Date.parse(a.row.updated_at ?? "");
      const right = Date.parse(b.row.updated_at ?? "");
      const aTime = Number.isFinite(left) ? left : 0;
      const bTime = Number.isFinite(right) ? right : 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.index - b.index;
    })
    .map((item) => item.row);
}

/** One less than the current top, so a new row sorts above the existing list. */
export function nextTopSort(orders: Array<number | undefined>): number {
  let min = 0;
  let seen = false;
  for (const order of orders) {
    const value = typeof order === "number" && Number.isFinite(order) ? order : 0;
    if (!seen || value < min) min = value;
    seen = true;
  }
  return seen ? min - 1 : 0;
}

export function isArchivedConversation(row: { archived?: boolean }): boolean {
  return row.archived === true;
}

/** A bot and a background task stay out of the project chat list. */
export function isProjectChat(row: { kind?: string | null; parent_id?: string | null }): boolean {
  return row.kind !== "subagent" && row.kind !== "bot" && !row.parent_id?.trim();
}

export type SidebarBot = {
  id: string;
  title: string;
  path: string;
  project: string;
  /** A task is waiting on the user, or still running. Empty when the bot is idle. */
  mark: "" | "running" | "needs-you";
};

/**
 * Bots across every project, newest update first.
 * A task that needs the user wins over one that is only running.
 */
export function sidebarBots<
  T extends {
    id: string;
    title?: string;
    kind?: string | null;
    parent_id?: string | null;
    archived?: boolean;
    updated_at?: string;
  },
>(
  groups: { name: string; path: string; conversations: T[] }[],
  runningIds: Readonly<Record<string, unknown>> = {},
  needsYouIds: ReadonlySet<string> = new Set(),
): SidebarBot[] {
  const rows: (SidebarBot & { updated: string })[] = [];
  for (const group of groups) {
    const tasks = group.conversations.filter((row) => Boolean(row.parent_id?.trim()) && row.archived !== true);
    for (const row of group.conversations) {
      if (row.kind !== "bot" || row.archived === true) continue;
      const children = tasks.filter((task) => task.parent_id === row.id);
      const needsYou = children.some((task) => needsYouIds.has(task.id));
      const running = children.some((task) => task.id in runningIds);
      rows.push({
        id: row.id,
        title: (row.title || "Bot").trim() || "Bot",
        path: group.path,
        project: group.name,
        mark: needsYou ? "needs-you" : running ? "running" : "",
        updated: row.updated_at ?? "",
      });
    }
  }
  rows.sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : a.title.localeCompare(b.title)));
  return rows.map(({ updated: _updated, ...bot }) => bot);
}

export type SidebarThread = {
  id: string;
  title: string;
  path: string;
  project: string;
  /** Set when the chat lives on a linked checkout. */
  branch: string;
  updatedAt: string;
  preview: string;
  model: string;
  modelsUsed: string[];
  /** Empty when the chat is on this Mac. Otherwise the server name. */
  server: string;
  /** Set when the chat is on a cloud machine. The sidebar icon opens its card. */
  machine?: { host: string; port: number; online: boolean };
};

type ThreadSource = {
  name: string;
  path: string;
  branch?: string;
  remote?: boolean;
  server?: { machineName?: string; host?: string; port?: number; online?: boolean } | null;
  serverName?: string;
  conversations: {
    id: string;
    title?: string;
    updated_at?: string;
    preview?: string;
    model?: string | null;
    models_used?: string[] | null;
    archived?: boolean;
    kind?: string | null;
    parent_id?: string | null;
  }[];
};

function threadMachine(source: ThreadSource): { machine?: { host: string; port: number; online: boolean } } {
  const host = source.server?.host?.trim() ?? "";
  if (!host) return {};
  const port = source.server?.port;
  return {
    machine: {
      host,
      port: port && port > 0 ? port : 22,
      online: source.server?.online !== false,
    },
  };
}

function threadServer(source: ThreadSource): string {
  const named = source.serverName?.trim() || source.server?.machineName?.trim() || source.server?.host?.trim() || "";
  if (!source.remote && !source.server && !named) return "";
  return named || "Server";
}

/**
 * Every project chat, newest first. Bots, background tasks, and archived chats stay out.
 * The same id is listed once. A later source does not cover the project that owns it.
 */
export function sidebarThreads(groups: readonly ThreadSource[], extra: readonly ThreadSource[] = []): SidebarThread[] {
  const seen = new Set<string>();
  const items: SidebarThread[] = [];
  for (const source of [...groups, ...extra]) {
    for (const row of source.conversations) {
      if (!isProjectChat(row)) continue;
      if (isArchivedConversation(row)) {
        seen.add(row.id);
        continue;
      }
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      items.push({
        id: row.id,
        title: (row.title || "New chat").trim() || "New chat",
        path: source.path,
        project: source.name || folderName(source.path),
        branch: source.branch?.trim() ?? "",
        updatedAt: row.updated_at ?? "",
        preview: row.preview?.trim() ?? "",
        model: row.model?.trim() ?? "",
        modelsUsed: (row.models_used ?? []).map((id) => id.trim()).filter(Boolean),
        server: threadServer(source),
        ...threadMachine(source),
      });
    }
  }
  items.sort((a, b) => {
    const left = Date.parse(a.updatedAt);
    const right = Date.parse(b.updatedAt);
    return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
  });
  return items;
}

/** Chats shown in the normal sidebar, or only the archived ones when the archive is open. */
export function visibleConversations<
  T extends { archived?: boolean; journey_id?: string | null; kind?: string | null; parent_id?: string | null },
>(conversations: T[], showArchived: boolean): T[] {
  return conversations.filter((row) => isProjectChat(row) && isArchivedConversation(row) === showArchived);
}

/**
 * The chat to open for a project. The saved id wins, including an empty "New chat"
 * the user just opened. A titled chat is only preferred when nothing was saved,
 * so a local empty draft does not cover a cloud conversation on startup.
 */
export function preferredOpenConversation<T extends { id: string; title?: string; kind?: string; archived?: boolean }>(
  rows: T[],
  savedId = "",
): T | undefined {
  const visible = rows.filter((row) => row.archived !== true && isProjectChat(row));
  const saved = visible.find((row) => row.id === savedId);
  if (saved) return saved;
  return visible.find((row) => !isEmptyChatDraft(row)) ?? visible[0];
}

export function projectHasArchived(conversations: { archived?: boolean }[]): boolean {
  return conversations.some(isArchivedConversation);
}

export function isSameProject(a: string, b: string): boolean {
  return Boolean(a) && Boolean(b) && projectKey(a) === projectKey(b);
}

export type ProjectGroupMember = { path: string; alias: string; name: string };

export type ProjectGroupRow = {
  path: string;
  name: string;
  members: ProjectGroupMember[];
};

/**
 * Members leave the top-level list and sit under their group, in stored order.
 * A member path the project list does not have is skipped.
 */
export function nestGroupedProjects<T extends { path: string }>(
  projects: T[],
  groups: ProjectGroupRow[],
): { top: T[]; byGroup: Map<string, T[]> } {
  const memberKeys = new Set<string>();
  for (const group of groups) {
    for (const member of group.members) memberKeys.add(projectKey(member.path));
  }
  const top = projects.filter((row) => !memberKeys.has(projectKey(row.path)));
  const byGroup = new Map<string, T[]>();
  for (const group of groups) {
    const rows: T[] = [];
    for (const member of group.members) {
      const found = projects.find((row) => isSameProject(row.path, member.path));
      if (found) rows.push(found);
    }
    byGroup.set(projectKey(group.path), rows);
  }
  return { top, byGroup };
}

/** Sidebar order for the project menu. Group members sit under their group. */
export function projectMenuRows<T extends { path: string; name: string }>(
  projects: T[],
  groups: ProjectGroupRow[],
  query = "",
): { row: T; depth: number }[] {
  const nested = nestGroupedProjects(projects, groups);
  const q = query.trim().toLowerCase();
  const hit = (row: T) => !q || row.name.toLowerCase().includes(q) || row.path.toLowerCase().includes(q);
  const out: { row: T; depth: number }[] = [];
  for (const row of nested.top) {
    const children = nested.byGroup.get(projectKey(row.path)) ?? [];
    if (!children.length) {
      if (hit(row)) out.push({ row, depth: 0 });
      continue;
    }
    const matched = children.filter(hit);
    if (!hit(row) && matched.length === 0) continue;
    out.push({ row, depth: 0 });
    for (const child of hit(row) ? children : matched) out.push({ row: child, depth: 1 });
  }
  return out;
}

/** Cmd/Ctrl toggles a project into the set. A plain click clears it. */
export function toggleProjectSelection(current: string[], path: string, cmdKey: boolean): string[] {
  if (!cmdKey) return [];
  const hit = current.some((row) => isSameProject(row, path));
  return hit ? current.filter((row) => !isSameProject(row, path)) : [...current, path];
}

/** The group that owns this path, or empty when the path is a normal project. */
export function groupOwningPath(path: string, groups: ProjectGroupRow[]): string {
  const direct = groups.find((group) => isSameProject(group.path, path));
  if (direct) return direct.path;
  return groups.find((group) => group.members.some((member) => isSameProject(member.path, path)))?.path ?? "";
}

/** `alias/file` inside a group. Empty when the path has no alias. */
export function splitGroupPath(path: string): { alias: string; rest: string } | null {
  const clean = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const slash = clean.indexOf("/");
  if (slash <= 0) return null;
  return { alias: clean.slice(0, slash), rest: clean.slice(slash + 1) };
}

export function oneGroupRepo(
  members: ProjectGroupMember[],
  paths: string[],
): { path: string; paths: string[] } | { error: string } {
  if (!paths.length) return { error: "Stage a file in one repository first." };
  let workspace = "";
  const stripped: string[] = [];
  for (const path of paths) {
    const split = splitGroupPath(path);
    if (!split?.rest) return { error: "That path is not inside a repository." };
    const member = members.find((row) => row.alias.toLowerCase() === split.alias.toLowerCase());
    if (!member) return { error: "That repository is not in this group." };
    if (workspace && !isSameProject(workspace, member.path)) {
      return { error: "A change cannot span two repositories." };
    }
    workspace = member.path;
    stripped.push(split.rest);
  }
  return { path: workspace, paths: stripped };
}

/**
 * The sidebar lists every project until one is chosen.
 * A path that is not in the list means every project, so a removed folder
 * does not leave the sidebar blank.
 */
export function focusedProjectGroups<T extends { path: string }>(groups: T[], focusPath: string): T[] {
  if (!sidebarFocusPath(focusPath, groups)) return groups;
  return groups.filter((group) => isSameProject(group.path, focusPath));
}

/** Empty when no project is focused, or the saved path is no longer in the list. */
export function sidebarFocusPath(focusPath: string, groups: { path: string }[]): string {
  if (!focusPath) return "";
  return groups.some((group) => isSameProject(group.path, focusPath)) ? focusPath : "";
}

/** True when this folder is in the saved favorite list. */
export function isProjectFavorite(paths: readonly string[], path: string): boolean {
  if (!path.trim()) return false;
  return paths.some((item) => isSameProject(item, path));
}

/** Add the project, or remove it when it is already a favorite. */
export function toggleProjectFavorite(paths: readonly string[], path: string): string[] {
  const next = path.trim();
  if (!next) return [...paths];
  if (isProjectFavorite(paths, next)) return paths.filter((item) => !isSameProject(item, next));
  return [...paths, next];
}

/** Favorites stay at the top. Everything else keeps its order. */
export function favoriteProjectsFirst<T extends { path: string }>(groups: T[], paths: readonly string[]): T[] {
  if (!paths.length || groups.length < 2) return groups;
  const favorites: T[] = [];
  const rest: T[] = [];
  for (const group of groups) {
    if (isProjectFavorite(paths, group.path)) favorites.push(group);
    else rest.push(group);
  }
  return favorites.length ? [...favorites, ...rest] : groups;
}

/** One sidebar chat. The project is part of the key because ids can repeat across folders. */
export type ChatSelection = { path: string; id: string };

export function chatSelectionKey(path: string, id: string): string {
  return `${projectKey(path)}\t${id}`;
}

export function sameChatSelection(a: ChatSelection, b: ChatSelection): boolean {
  return a.id === b.id && isSameProject(a.path, b.path);
}

/**
 * Click selection for the sidebar. A plain click keeps one chat. Cmd/Ctrl toggles
 * it into the set. Shift extends from the anchor through the visible order.
 */
export function nextChatSelection(
  current: ChatSelection[],
  anchor: ChatSelection | null,
  clicked: ChatSelection,
  order: ChatSelection[],
  mods: { toggle: boolean; range: boolean },
): { selected: ChatSelection[]; anchor: ChatSelection } {
  if (mods.range && anchor) {
    const from = order.findIndex((row) => sameChatSelection(row, anchor));
    const to = order.findIndex((row) => sameChatSelection(row, clicked));
    if (from >= 0 && to >= 0) {
      const [start, end] = from <= to ? [from, to] : [to, from];
      const range = order.slice(start, end + 1);
      if (mods.toggle) {
        const seen = new Set(current.map((row) => chatSelectionKey(row.path, row.id)));
        const extra = range.filter((row) => !seen.has(chatSelectionKey(row.path, row.id)));
        return { selected: [...current, ...extra], anchor };
      }
      return { selected: range, anchor };
    }
  }
  if (mods.toggle) {
    const hit = current.some((row) => sameChatSelection(row, clicked));
    return {
      selected: hit ? current.filter((row) => !sameChatSelection(row, clicked)) : [...current, clicked],
      anchor: clicked,
    };
  }
  return { selected: [clicked], anchor: clicked };
}

/** Chats a bulk action should touch. The right-clicked row joins the set when it was not already in it. */
export function archiveTargets(selected: ChatSelection[], clicked: ChatSelection): ChatSelection[] {
  if (selected.some((row) => sameChatSelection(row, clicked))) return selected;
  return [clicked];
}

export function buildProjectGroups(
  fromDisk: ProjectRow[],
  recents: string[],
  loaded: Record<string, ProjectSidebarData>,
): ProjectChatGroup[] {
  return mergeProjectRows(fromDisk, recents).map((row) => {
    const data = loaded[projectKey(row.path)];
    return {
      ...row,
      conversations: data?.conversations ?? [],
      journeys: data?.journeys ?? [],
    };
  });
}

/** Fields the sidebar paints. `updated_at` is left out so a save can refresh the age without rebuilding the row. */
export function sameSidebarConversation(a: ConversationSummary, b: ConversationSummary): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.kind === b.kind &&
    (a.journey_id ?? null) === (b.journey_id ?? null) &&
    (a.sort_order ?? 0) === (b.sort_order ?? 0) &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.effort ?? null) === (b.effort ?? null) &&
    (a.context_window ?? null) === (b.context_window ?? null) &&
    (a.permission ?? null) === (b.permission ?? null) &&
    (a.archived ?? false) === (b.archived ?? false) &&
    sameModelList(a.models_used, b.models_used)
  );
}

function sameModelList(a?: readonly string[] | null, b?: readonly string[] | null): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Keep the previous row when the sidebar would paint the same card.
 * A timestamp that changes `now` to `1m` is a new row. One that stays inside the same minute is not.
 */
export function patchSidebarConversation(
  prev: ConversationSummary | undefined,
  next: ConversationSummary,
  nowMs = Date.now(),
): ConversationSummary {
  if (!prev) return next;
  if (!sameSidebarConversation(prev, next)) return { ...prev, ...next, id: next.id };
  if (prev.updated_at === next.updated_at) return prev;
  if (formatRelativeAge(prev.updated_at, nowMs) !== formatRelativeAge(next.updated_at, nowMs)) {
    return { ...prev, ...next, id: next.id };
  }
  return prev;
}

/** Replace a list only when a row the sidebar paints actually changed. */
export function patchSidebarConversations(
  prev: ConversationSummary[],
  next: ConversationSummary[],
  nowMs = Date.now(),
): ConversationSummary[] {
  const patchAt = (before: ConversationSummary | undefined, row: ConversationSummary) =>
    patchSidebarConversation(before, row, nowMs);
  if (prev.length !== next.length) {
    return next.map((row, i) => patchAt(prev[i]?.id === row.id ? prev[i] : prev.find((item) => item.id === row.id), row));
  }
  let changed = false;
  const rows = next.map((row, i) => {
    const before = prev[i];
    const patched = patchAt(before?.id === row.id ? before : undefined, row);
    if (patched !== before) changed = true;
    return patched;
  });
  return changed ? rows : prev;
}

export function renameConversationInGroups(
  groups: ProjectChatGroup[],
  id: string,
  patch: Partial<ConversationSummary>,
): { groups: ProjectChatGroup[]; found: boolean } {
  let found = false;
  const next = groups.map((group) => {
    if (!group.conversations.some((row) => row.id === id)) return group;
    found = true;
    return {
      ...group,
      conversations: group.conversations.map((row) => (row.id === id ? { ...row, ...patch, id } : row)),
    };
  });
  return { groups: found ? next : groups, found };
}

/**
 * The first launch frame. A project in the snapshot already has its chats, so the
 * sidebar can paint them with the header instead of inserting them a moment later.
 * A project the snapshot does not know keeps an empty list and is filled afterwards.
 */
export function groupsFromSidebarSnapshot(
  rows: ProjectRow[],
  snapshot: { path: string; conversations: ConversationSummary[]; journeys: JourneySummary[] }[],
): ProjectChatGroup[] {
  const byPath = new Map(snapshot.map((group) => [projectKey(group.path), group]));
  return rows.map((row) => {
    const cached = byPath.get(projectKey(row.path));
    return {
      ...row,
      conversations: cached?.conversations ?? [],
      journeys: cached?.journeys ?? [],
    };
  });
}

/**
 * A startup pass loads projects one at a time. `incoming` is only the prefix
 * that has finished. Projects not in that prefix keep the chats they already had,
 * so a later pass does not flash "No chats yet" over them.
 *
 * A project created or opened after that pass started is not in `incoming`.
 * It stays in the list. Dropping it would hide the folder the user just added.
 */
export function mergeLoadedProjectGroups(
  previous: ProjectChatGroup[],
  incoming: ProjectChatGroup[],
): ProjectChatGroup[] {
  const seen = new Set(incoming.map((group) => projectKey(group.path)));
  const kept = previous.filter((group) => !seen.has(projectKey(group.path)));
  const filled = incoming.map((group) => {
    if (group.conversations.length > 0 || group.journeys.length > 0) {
      return keepServerMark(group, previous);
    }
    const before = previous.find((row) => isSameProject(row.path, group.path));
    if (!before) return keepServerMark(group, previous);
    // The local mount of a cloud project is empty. That read is not the server
    // list, so a pass that came back empty keeps the copy already on screen.
    if (group.remote || before.remote) {
      if (before.conversations.length > 0 || before.journeys.length > 0) {
        return keepServerMark(
          { ...group, conversations: before.conversations, journeys: before.journeys },
          previous,
        );
      }
      return keepServerMark(group, previous);
    }
    return keepServerMark(group, previous);
  });
  return [...filled, ...kept];
}

/**
 * An empty "New chat" on a cloud project was saved in the local mount, not on the server.
 * A chat that already has a title stays.
 */
export function isLocalCloudDraft(row: { title?: string }): boolean {
  return isEmptyChatDraft(row);
}

export function isEmptyChatDraft(row: { title?: string }): boolean {
  return (row.title || "New chat").trim() === "New chat";
}

export type SidebarActivityStatus = "running" | "finished";

/** One chat in the overview above the project list. */
export type SidebarActivityItem = {
  id: string;
  title: string;
  path: string;
  project: string;
  status: SidebarActivityStatus;
  updatedAt: string;
  /** Model id for this chat. Empty when the row has not stored one. */
  model: string;
};

const ACTIVITY_LIMIT = 8;

/**
 * Chats worth a glance above the projects.
 * A turn that is still running comes first. A reply the user has not opened yet follows it.
 * Archived chats stay in the archive. The same id is listed once, under the project that owns it.
 */
export function sidebarActivity(
  groups: { name: string; path: string; conversations: ConversationSummary[] }[],
  runningIds: Readonly<Record<string, unknown>>,
  unseenIds: ReadonlySet<string>,
  extra: { path: string; conversations: ConversationSummary[] }[] = [],
): SidebarActivityItem[] {
  const seen = new Set<string>();
  const items: SidebarActivityItem[] = [];
  const sources = [
    ...groups.map((group) => ({ name: group.name, path: group.path, conversations: group.conversations })),
    ...extra.map((row) => ({ name: folderName(row.path), path: row.path, conversations: row.conversations })),
  ];
  for (const source of sources) {
    for (const row of source.conversations) {
      if (!isProjectChat(row)) continue;
      if (isArchivedConversation(row)) {
        seen.add(row.id);
        continue;
      }
      if (seen.has(row.id)) continue;
      const status: SidebarActivityStatus | null =
        row.id in runningIds ? "running" : unseenIds.has(row.id) ? "finished" : null;
      if (!status) continue;
      seen.add(row.id);
      items.push({
        id: row.id,
        title: (row.title || "New chat").trim() || "New chat",
        path: source.path,
        project: source.name || folderName(source.path),
        status,
        updatedAt: row.updated_at,
        model: row.model?.trim() ?? "",
      });
    }
  }
  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === "running" ? -1 : 1;
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
  return items.slice(0, ACTIVITY_LIMIT);
}

/** How many running chats sit on the dock before the rest collapse into a plus. */
export const RUNNING_BADGE_SHOWN = 4;

/**
 * The minimized running badges on the usage card.
 * Four or fewer each get a mark. Five or more keep four and a plus for the rest.
 */
export function runningBadgeWindow<T>(items: readonly T[]): { shown: T[]; extra: number } {
  if (items.length <= RUNNING_BADGE_SHOWN) return { shown: [...items], extra: 0 };
  return { shown: items.slice(0, RUNNING_BADGE_SHOWN), extra: items.length - RUNNING_BADGE_SHOWN };
}

/** Match a chat or its project against the sidebar search. An empty query matches everything. */
export function matchesSidebarQuery(query: string, ...fields: (string | null | undefined)[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => (field ?? "").toLowerCase().includes(needle));
}

function cloudChatsWithoutLocalDrafts(rows: ConversationSummary[]): ConversationSummary[] {
  return rows.filter((row) => !isLocalCloudDraft(row));
}

/** A list pass does not know whether the server is up. Keep the mark the open project already has. */
function keepServerMark(group: ProjectChatGroup, previous: ProjectChatGroup[]): ProjectChatGroup {
  if (group.server) return group;
  const before = previous.find((row) => isSameProject(row.path, group.path));
  if (!before?.server || Boolean(before.remote) !== Boolean(group.remote)) return group;
  return { ...group, server: before.server };
}

/**
 * A linked worktree is a child of its repo, not its own project.
 * The open workspace still points at that folder, so a live chat update must not
 * add it to the top of the sidebar while its conversation opens.
 */
export function isLinkedWorktreePath(path: string, worktrees: { path: string; main?: boolean; bare?: boolean }[]): boolean {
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
 */
export function syncOpenProjectSidebar(
  groups: ProjectChatGroup[],
  path: string,
  conversations: ConversationSummary[],
  remote: ProjectServerMark | null,
  chatsLoadedFor: string,
  remoteLoadedFor: string,
): ProjectChatGroup[] {
  const placed =
    path && isSameProject(chatsLoadedFor, path) && conversations.length > 0
      ? placeProjectChats(groups, path, conversations, [], chatsLoadedFor)
      : groups;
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
    a.remotePath === b.remotePath &&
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
    if (!host) return { ...row, remote: true };
    const port = machine && machine.port > 0 ? machine.port : 22;
    const previous = row.server;
    const sameHost = previous?.host.trim().toLowerCase() === host.toLowerCase() && previous.port === port;
    return {
      ...row,
      remote: true,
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
