import { folderName, mergeProjectRows, projectKey, type ProjectRow } from "./core.ts";
import { formatRelativeAge, parsedStamp } from "./relative-time.ts";
import type { ConversationSummary, Journey as JourneySummary } from "./tauri.ts";

export type ProjectSidebarData = {
  conversations: ConversationSummary[];
  journeys: JourneySummary[];
};

export type ProjectChatGroup = ProjectRow & ProjectSidebarData;

/**
 * A turn moves the sidebar clock. Opening a chat can save a notice or a
 * backfilled reply time, and that save must keep the clock already on the row.
 * An empty result tells the store to leave its column alone.
 */
export function sidebarUpdatedAt(touch: boolean | undefined, existing: string | undefined, now: string): string {
  if (touch !== false) return now;
  return existing?.trim() ?? "";
}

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

/** A bot, a background task, and a stored issue conversation stay out of the project chat list. */
export function isProjectChat(row: { kind?: string | null; parent_id?: string | null }): boolean {
  return row.kind !== "subagent" && row.kind !== "bot" && row.kind !== "issue" && !row.parent_id?.trim();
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
  /**
   * Every folder that lists this chat. The open checkout is one of them, so the
   * row stays selected without sending the user back to the main project.
   */
  homes?: string[];
  /** Set when this row is a captain, so the sidebar can keep it out of the chat list. */
  kind?: string;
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

type ListedSidebarChat = SidebarThread;

function sidebarChatStamp(value: string | undefined): number {
  const parsed = parsedStamp(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function addThreadHome(homes: string[] | undefined, path: string): string[] {
  const next = homes?.length ? [...homes] : [];
  if (!path || next.some((item) => isSameProject(item, path))) return next;
  next.push(path);
  return next;
}

function listedSidebarChat(source: ThreadSource, row: ThreadSource["conversations"][number]): ListedSidebarChat {
  return {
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
    homes: [source.path],
    ...(row.kind === "captain" ? { kind: "captain" } : {}),
    ...threadMachine(source),
  };
}

/**
 * A newer copy may refresh the title and the clock. It must not move the row
 * onto a linked checkout, or opening it leaves the project that owns the chat.
 */
function refreshListedChat(item: ListedSidebarChat, row: ThreadSource["conversations"][number], path: string) {
  item.homes = addThreadHome(item.homes, path);
  if (sidebarChatStamp(row.updated_at) <= sidebarChatStamp(item.updatedAt)) return;
  item.updatedAt = row.updated_at ?? "";
  const title = (row.title || "").trim();
  if (title && title !== "New chat") item.title = title;
  const preview = row.preview?.trim() ?? "";
  if (preview) item.preview = preview;
  const model = row.model?.trim() ?? "";
  if (model) item.model = model;
  const used = (row.models_used ?? []).map((id) => id.trim()).filter(Boolean);
  if (used.length) item.modelsUsed = used;
  if (row.kind === "captain") item.kind = "captain";
}

/**
 * Project chats stay per folder, because two projects can reuse an id.
 * A linked checkout is not a second chat. Its copy refreshes the project row,
 * and a settled copy removes that row. An archived project does not hide a
 * different project's chat that happens to use the same id.
 */
function collectSidebarChats(groups: readonly ThreadSource[], extra: readonly ThreadSource[]): ListedSidebarChat[] {
  const claims = new Map<string, number>();
  const items: ListedSidebarChat[] = [];
  for (const source of groups) {
    for (const row of source.conversations) {
      if (!row.id || !isProjectChat(row)) continue;
      claims.set(row.id, (claims.get(row.id) ?? 0) + 1);
      if (isArchivedConversation(row)) continue;
      items.push(listedSidebarChat(source, row));
    }
  }
  if (!extra.length) return items;
  const byId = new Map<string, ListedSidebarChat[]>();
  for (const item of items) {
    const list = byId.get(item.id);
    if (list) list.push(item);
    else byId.set(item.id, [item]);
  }
  for (const source of extra) {
    for (const row of source.conversations) {
      if (!row.id || !isProjectChat(row)) continue;
      const owners = claims.get(row.id) ?? 0;
      // Two projects already use this id. A checkout copy cannot tell which one it is.
      if (owners > 1) continue;
      const matches = byId.get(row.id) ?? [];
      if (owners === 1 || matches.length > 0) {
        if (matches.length !== 1) continue;
        const item = matches[0];
        if (!item) continue;
        if (isArchivedConversation(row)) {
          items.splice(items.indexOf(item), 1);
          byId.delete(row.id);
          continue;
        }
        refreshListedChat(item, row, source.path);
        continue;
      }
      if (isArchivedConversation(row)) continue;
      const added = listedSidebarChat(source, row);
      items.push(added);
      byId.set(row.id, [added]);
    }
  }
  return items;
}

/** A project plus the linked checkouts that still belong to it. An empty scope means every project. */
export function projectScopePaths(
  projectPath: string,
  worktrees: readonly (readonly { path: string; main?: boolean }[])[],
): string[] {
  const paths = [projectPath];
  for (const rows of worktrees) {
    const main = rows.find((row) => row.main);
    if (!main || !isSameProject(main.path, projectPath)) continue;
    for (const row of rows) {
      if (!paths.some((path) => isSameProject(path, row.path))) paths.push(row.path);
    }
  }
  return paths;
}

/** True when this chat lives in the selected project. No selection keeps every chat. */
export function chatInProjectScope(
  chat: { path: string; homes?: readonly string[] },
  scope: readonly string[],
): boolean {
  if (scope.length === 0) return true;
  if (scope.some((path) => isSameProject(path, chat.path))) return true;
  return (chat.homes ?? []).some((home) => scope.some((path) => isSameProject(path, home)));
}

/**
 * Every project chat, newest first. Bots, background tasks, and archived chats stay out.
 */
export function sidebarThreads(groups: readonly ThreadSource[], extra: readonly ThreadSource[] = []): SidebarThread[] {
  const items = collectSidebarChats(groups, extra).map((thread) => ({ ...thread }));
  items.sort((a, b) => {
    const byTime = sidebarChatStamp(b.updatedAt) - sidebarChatStamp(a.updatedAt);
    if (byTime !== 0) return byTime;
    // Same moment must not follow whichever project was copied last.
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return items;
}

const SIDEBAR_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A running or open chat stays on the list. Everything else has to have been
 * updated inside the recent window. Order is left as given.
 */
export function recentSidebarThreads<T extends { id: string; updatedAt: string }>(
  threads: readonly T[],
  options: { now: number; days: number; activeIds?: ReadonlySet<string> },
): T[] {
  return sidebarAgeSections(threads, options).active;
}

/** Chats kept up top, brought back for another window, or sent to the past section early. */
export type SidebarChatHold = {
  stay: readonly string[];
  returned: Readonly<Record<string, number>>;
  parked: Readonly<Record<string, number>>;
};

export const EMPTY_SIDEBAR_CHAT_HOLD: SidebarChatHold = { stay: [], returned: {}, parked: {} };

/**
 * The recent window stays on top. Older chats fall into `past`.
 * A stayed chat never falls. Parking sends a chat to `past` until a newer update,
 * even when it is open. Moving one back keeps it on top for another window.
 * A running or open chat stays on top unless it was parked.
 */
export function sidebarAgeSections<T extends { id: string; updatedAt: string }>(
  threads: readonly T[],
  options: { now: number; days: number; activeIds?: ReadonlySet<string>; hold?: SidebarChatHold },
): { active: T[]; past: T[] } {
  const windowMs = options.days * SIDEBAR_DAY_MS;
  const hold = options.hold ?? EMPTY_SIDEBAR_CHAT_HOLD;
  const staying = new Set(hold.stay);
  const active: T[] = [];
  const past: T[] = [];
  for (const row of threads) {
    if (sidebarChatIsActive(row, options.now, windowMs, options.activeIds, staying, hold)) active.push(row);
    else past.push(row);
  }
  return { active, past };
}

function sidebarChatIsActive(
  row: { id: string; updatedAt: string },
  now: number,
  windowMs: number,
  activeIds: ReadonlySet<string> | undefined,
  staying: ReadonlySet<string>,
  hold: SidebarChatHold,
): boolean {
  if (staying.has(row.id)) return true;
  const stamp = parsedStamp(row.updatedAt);
  const parkedAt = hold.parked[row.id];
  if (Number.isFinite(parkedAt) && (!Number.isFinite(stamp) || stamp <= parkedAt)) return false;
  if (activeIds?.has(row.id)) return true;
  if (Number.isFinite(stamp) && now - stamp <= windowMs) return true;
  const returnedAt = hold.returned[row.id];
  return Number.isFinite(returnedAt) && now - returnedAt <= windowMs;
}

/** Keep this chat in the active list after the window has passed. */
export function sidebarStay(hold: SidebarChatHold, id: string, on: boolean): SidebarChatHold {
  const stay = hold.stay.filter((item) => item !== id);
  if (on) stay.push(id);
  const returned = { ...hold.returned };
  const parked = { ...hold.parked };
  delete returned[id];
  delete parked[id];
  return { stay, returned, parked };
}

/** Bring a past chat back to the active list for another window. */
export function sidebarMoveBack(hold: SidebarChatHold, id: string, now: number): SidebarChatHold {
  const parked = { ...hold.parked };
  delete parked[id];
  return {
    stay: hold.stay.filter((item) => item !== id),
    returned: { ...hold.returned, [id]: now },
    parked,
  };
}

/** Put a chat in the past section even though it is still inside the window. */
export function sidebarMoveToPast(hold: SidebarChatHold, id: string, now: number): SidebarChatHold {
  const returned = { ...hold.returned };
  delete returned[id];
  return {
    stay: hold.stay.filter((item) => item !== id),
    returned,
    parked: { ...hold.parked, [id]: now },
  };
}

/** Open the chat where the user already is when that folder lists it. Otherwise open the project that owns it. */
export function threadOpenPath(thread: { path: string; homes?: readonly string[] }, workspace: string): string {
  const homes = thread.homes?.length ? thread.homes : [thread.path];
  return homes.find((path) => isSameProject(path, workspace)) || thread.path;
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
  return Boolean(a) && Boolean(b) && (a === b || projectKey(a) === projectKey(b));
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

/**
 * A name search must not match the home folder in every absolute path.
 * `Twan` finds TwanAgent, not every project under `/Users/twanluttik`.
 * A query with a slash still searches the full path.
 */
export function projectMenuHit(row: { name: string; path: string }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (row.name.toLowerCase().includes(q)) return true;
  if (q.includes("/") || q.includes("\\")) return row.path.toLowerCase().includes(q);
  const leaf = row.path.split(/[/\\]/).pop()?.toLowerCase() ?? "";
  return leaf.includes(q);
}

/** Sidebar order for the project menu. Group members sit under their group. */
export function projectMenuRows<T extends { path: string; name: string }>(
  projects: T[],
  groups: ProjectGroupRow[],
  query = "",
): { row: T; depth: number }[] {
  const nested = nestGroupedProjects(projects, groups);
  const hit = (row: T) => projectMenuHit(row, query);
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

/** Splits menu rows into favorites and the rest. Members of a group stay under it. */
export function projectMenuSections<T extends { row: { path: string }; depth: number }>(
  rows: T[],
  favorites: readonly string[],
): { pinned: T[]; rest: T[] } {
  const pinned: T[] = [];
  const rest: T[] = [];
  let into = rest;
  for (const item of rows) {
    if (item.depth === 0) into = isProjectFavorite(favorites, item.row.path) ? pinned : rest;
    into.push(item);
  }
  return { pinned, rest };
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
    (a.provider_account || null) === (b.provider_account || null) &&
    (a.archived ?? false) === (b.archived ?? false) &&
    (a.preview ?? "") === (b.preview ?? "") &&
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
  path = "",
): { groups: ProjectChatGroup[]; found: boolean } {
  let found = false;
  const next = groups.map((group) => {
    if (path && !isSameProject(group.path, path)) return group;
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
  const listed = collectSidebarChats(
    groups,
    extra.map((row) => ({ name: folderName(row.path), path: row.path, conversations: row.conversations })),
  );
  const items: SidebarActivityItem[] = [];
  for (const row of listed) {
    const status: SidebarActivityStatus | null =
      row.id in runningIds ? "running" : unseenIds.has(row.id) ? "finished" : null;
    if (!status) continue;
    items.push({
      id: row.id,
      title: row.title,
      path: row.path,
      project: row.project,
      status,
      updatedAt: row.updatedAt,
      model: row.model,
    });
  }
  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === "running" ? -1 : 1;
    return sidebarChatStamp(b.updatedAt) - sidebarChatStamp(a.updatedAt);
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

/** A list pass does not know whether the server is up. Keep the mark the open project already has. */
function keepServerMark(group: ProjectChatGroup, previous: ProjectChatGroup[]): ProjectChatGroup {
  if (group.server) return group;
  const before = previous.find((row) => isSameProject(row.path, group.path));
  if (!before?.server || Boolean(before.remote) !== Boolean(group.remote)) return group;
  return { ...group, server: before.server };
}






export type { ProjectServerMark } from "./project-sidebar.ts";
export {
  adoptSavedProject,
  applyLiveProjectChats,
  applyProjectPresence,
  conversationForOpen,
  expandCollapsedProject,
  isAppProject,
  isLinkedWorktreePath,
  isProjectCollapsed,
  moveProjectGroup,
  placeProjectChats,
  expectSidebarChat,
  forgetSidebarChat,
  insertExpectedChats,
  prependChatInGroups,
  prependProjectChat,
  sidebarChatExpected,
  unlistedSidebarChats,
  removeProjectGroup,
  relocateProjectGroup,
  sameJourneyList,
  sameSidebarConversationList,
  sidebarProjects,
  sidebarTodoKey,
  stampProjectServer,
  syncOpenProjectSidebar,
  toggleCollapsedProject,
  patchProjectConversations,
  upsertProjectGroup,
  withRemoteServers,
} from "./project-sidebar.ts";







