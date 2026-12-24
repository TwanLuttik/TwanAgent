import { folderName, projectKey, type ProjectRow } from "./core.ts";
import { parsePermissionMode } from "./permission.ts";
import { isLinkedWorktreePath } from "./project-sidebar.ts";
import type { ConversationSummary, GitPullRequest, GitWorktree, GitWorktreeAdd } from "./tauri.ts";

/** Lists the sidebar loaded, keyed by the main checkout. A turn reads this without asking git again. */
const lists = new Map<string, GitWorktree[]>();
/** Conversations of a linked checkout, keyed by that folder. The tab strip reads titles from here. */
const chats = new Map<string, ConversationSummary[]>();
/** Deleted this session. A fetch that started earlier must not put the row back. */
const forgottenChatIds = new Set<string>();
/** Settled this session. A fetch that started earlier must not clear the archive flag. */
const settledChatIds = new Set<string>();
/** Last title painted for a chat. Switching checkouts must not replace it with "Chat". */
const tabTitles = new Map<string, string>();
const listeners = new Set<() => void>();
let revision = 0;

/** Bumps when a list or a suggested branch name changes, so a composer can redraw. */
export function worktreeNameRevision(): number {
  return revision;
}

export function publishWorktreeLists(next: Record<string, GitWorktree[]>): void {
  lists.clear();
  for (const [key, rows] of Object.entries(next)) {
    if (rows.length) lists.set(projectKey(key), rows);
  }
  revision += 1;
  for (const listener of listeners) listener();
}

/** Drop linked checkouts. They stay nested under the main project, not in the focus list. */
export function withoutLinkedWorktrees<T extends { path: string }>(groups: T[]): T[] {
  const linked = linkedWorktrees();
  if (!linked.length) return groups;
  const keys = new Set(linked.map((row) => projectKey(row.path)));
  return groups.filter((group) => !keys.has(projectKey(group.path)));
}

/** Every linked checkout the sidebar has loaded, whatever repo it belongs to. */
export function linkedWorktrees(): GitWorktree[] {
  const out: GitWorktree[] = [];
  const seen = new Set<string>();
  for (const rows of lists.values()) {
    for (const row of rows) {
      if (row.main || row.bare) continue;
      const key = projectKey(row.path);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
  }
  return out;
}

export function worktreeListsFor(workspace: string): GitWorktree[] {
  const key = projectKey(workspace);
  for (const rows of lists.values()) {
    if (rows.some((row) => projectKey(row.path) === key)) return rows;
  }
  return [];
}

function withoutForgotten<T extends { id: string }>(rows: readonly T[]): T[] {
  if (!forgottenChatIds.size) return rows as T[];
  const next = rows.filter((row) => !row.id || !forgottenChatIds.has(row.id));
  return next.length === rows.length ? (rows as T[]) : next;
}

function withSettled<T extends { id: string; archived?: boolean }>(rows: readonly T[]): T[] {
  if (!settledChatIds.size) return rows as T[];
  let changed = false;
  const next = rows.map((row) => {
    if (!row.id || !settledChatIds.has(row.id) || row.archived === true) return row;
    changed = true;
    return { ...row, archived: true };
  });
  return changed ? next : (rows as T[]);
}

/** Remember a settle, and mark every published copy. A later fetch keeps the flag. */
export function markWorktreeChatSettled(id: string, settled: boolean): void {
  const clean = id.trim();
  if (!clean) return;
  if (settled) settledChatIds.add(clean);
  else settledChatIds.delete(clean);
  let changed = false;
  for (const [key, rows] of chats) {
    if (!rows.some((row) => row.id === clean && row.archived !== settled)) continue;
    chats.set(
      key,
      rows.map((row) => (row.id === clean ? { ...row, archived: settled } : row)),
    );
    changed = true;
  }
  if (changed) notifyWorktrees();
}

/** A delete that did not stick. The next fetch may list the chat again. */
export function recallWorktreeChat(id: string): void {
  const clean = id.trim();
  if (clean) forgottenChatIds.delete(clean);
}

export function publishWorktreeChats(next: Record<string, ConversationSummary[]>): void {
  chats.clear();
  for (const [key, rows] of Object.entries(next)) {
    chats.set(projectKey(key), withSettled(withoutForgotten(rows)));
  }
  revision += 1;
  for (const listener of listeners) listener();
}

/** Drop one chat from every checkout copy. A later fetch keeps it out. */
export function forgetWorktreeChat(id: string): boolean {
  const clean = id.trim();
  if (!clean) return false;
  forgottenChatIds.add(clean);
  let changed = false;
  for (const [key, rows] of chats) {
    if (!rows.some((row) => row.id === clean)) continue;
    chats.set(
      key,
      rows.filter((row) => row.id !== clean),
    );
    changed = true;
  }
  if (changed) notifyWorktrees();
  return changed;
}

/**
 * Linked checkouts only. The open project's chats are already on its group,
 * and a second copy is what puts a deleted thread back.
 */
export function worktreeChatsForThreads(
  rows: Record<string, ConversationSummary[]>,
  linked: readonly { path: string }[],
): [string, ConversationSummary[]][] {
  const keys = new Set(linked.map((row) => projectKey(row.path)));
  return Object.entries(rows).filter(([key]) => keys.has(projectKey(key)));
}

/**
 * Chats to paint under one linked checkout.
 * The main project already lists its own chats, so a copy here is a second row.
 * The same id on several checkouts is one chat. It stays on the first checkout
 * and the others do not repeat it.
 */
export function worktreeSidebarChats<T extends { id: string }>(
  path: string,
  byPath: Record<string, readonly T[]>,
  listedOnProject: ReadonlySet<string>,
  listedOnOtherProjects: ReadonlySet<string> = new Set(),
): T[] {
  const here = projectKey(path);
  const counts = new Map<string, number>();
  const first = new Map<string, string>();
  const seen = new Set<string>();
  for (const key of Object.keys(byPath).sort()) {
    const folder = projectKey(key);
    if (seen.has(folder)) continue;
    seen.add(folder);
    for (const row of byPath[key] ?? []) {
      if (!row.id) continue;
      counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
      if (!first.has(row.id)) first.set(row.id, folder);
    }
  }
  const mine = byPath[here] ?? byPath[path] ?? [];
  return mine.filter((row) => {
    if (!row.id || listedOnProject.has(row.id)) return false;
    if ((counts.get(row.id) ?? 0) <= 1) return true;
    // Repeated on every branch, and another project already has this id.
    if (listedOnOtherProjects.has(row.id)) return false;
    return first.get(row.id) === here;
  });
}

/**
 * The open checkout's live rows replace the fetched copy of the same id.
 * Ids that exist only in the live list stay out. That list can still be the project being left.
 */
export function withLiveWorktreeChats<T extends { id: string }>(listed: readonly T[], live: readonly T[]): T[] {
  if (!live.length) return listed as T[];
  const byId = new Map(live.map((row) => [row.id, row]));
  let changed = false;
  const next = listed.map((row) => {
    const fresh = byId.get(row.id);
    if (!fresh || fresh === row) return row;
    changed = true;
    return fresh;
  });
  const base = changed ? next : (listed as T[]);
  const settled = withSettled(base);
  return settled === listed ? (listed as T[]) : settled;
}

function notifyWorktrees() {
  revision += 1;
  for (const listener of listeners) listener();
}

/** The lists last published, so a new chat can be merged into the sidebar copy. */
export function publishedWorktreeChats(): Record<string, ConversationSummary[]> {
  return Object.fromEntries(chats);
}

/**
 * Chats this session created or finished on the open linked checkout.
 * A later clock replaces the stored row. An older one does not.
 */
export function noteOpenWorktreeChats(path: string, conversations: readonly ConversationSummary[]): void {
  if (!path || !conversations.length) return;
  if (!linkedWorktrees().some((row) => projectKey(row.path) === projectKey(path))) return;
  const key = projectKey(path);
  const current = chats.get(key) ?? [];
  const next = withUnlistedWorktreeChats(
    { [key]: current },
    { [key]: conversations.filter((row) => isSidebarChat(row)) },
  );
  const rows = next[key] ?? [];
  if (rows === current) return;
  chats.set(key, rows);
  notifyWorktrees();
}

function isSidebarChat(row: ConversationSummary): boolean {
  return row.kind !== "subagent" && row.kind !== "bot" && !row.parent_id?.trim() && row.archived !== true;
}

/**
 * A chat the model just started. Publish its worktree list first, or the chat
 * has no checkout to sit under and the sidebar drops it.
 * Returns the main checkout, so the parent project can be expanded. Empty when
 * this chat stayed in the current folder.
 */
export function acceptCreatedChat(
  path: string,
  chat: ConversationSummary,
  worktrees?: readonly GitWorktree[] | null,
): string {
  if (worktrees?.length) publishWorktreeList(path, [...worktrees]);
  noteWorktreeChat(path, chat);
  return worktrees?.find((row) => row.main)?.path ?? "";
}

export function noteWorktreeChat(path: string, chat: ConversationSummary): boolean {
  if (!path || !chat.id || forgottenChatIds.has(chat.id)) return false;
  if (!linkedWorktrees().some((row) => projectKey(row.path) === projectKey(path))) return false;
  const key = projectKey(path);
  const current = chats.get(key) ?? [];
  if (current.some((row) => row.id === chat.id)) return false;
  chats.set(key, [chat, ...current]);
  notifyWorktrees();
  return true;
}

/** A later stamp wins. The same moment keeps the row already stored. */
function newerWorktreeChat<T extends { updated_at?: string; archived?: boolean }>(current: T, incoming: T): T {
  const left = Date.parse(current.updated_at ?? "");
  const right = Date.parse(incoming.updated_at ?? "");
  // A settle is a user action. An older or equal fetch must not clear it.
  if (current.archived === true && incoming.archived !== true) {
    if (!Number.isFinite(right) || !Number.isFinite(left) || right <= left) return current;
  }
  if (!Number.isFinite(right)) return current;
  if (!Number.isFinite(left) || right > left) return incoming;
  return current;
}

/** Keep chats a fetch has not returned yet, and take a newer stamp for one it has. */
export function withUnlistedWorktreeChats(
  listed: Record<string, ConversationSummary[]>,
  live: Record<string, ConversationSummary[]>,
): Record<string, ConversationSummary[]> {
  const next: Record<string, ConversationSummary[]> = {};
  let changed = false;
  for (const [key, rows] of Object.entries(listed)) {
    const kept = withSettled(withoutForgotten(rows));
    next[key] = kept;
    if (kept !== rows) changed = true;
  }
  const fetchedAt = new Map<string, string>();
  for (const [key, rows] of Object.entries(next)) {
    const folder = projectKey(key);
    for (const row of rows) {
      if (row.id && !fetchedAt.has(row.id)) fetchedAt.set(row.id, folder);
    }
  }
  for (const [key, rows] of Object.entries(live)) {
    const have = next[key] ?? [];
    const incoming = withSettled(withoutForgotten(rows));
    let refreshed = have;
    let listChanged = false;
    if (incoming.length && have.length) {
      const byId = new Map(incoming.map((row) => [row.id, row]));
      const mapped = have.map((row) => {
        const fresh = byId.get(row.id);
        if (!fresh) return row;
        const picked = newerWorktreeChat(row, fresh);
        if (picked !== row) listChanged = true;
        return picked;
      });
      if (listChanged) refreshed = mapped;
    }
    const known = new Set(refreshed.map((row) => row.id));
    const fresh = incoming.filter((row) => {
      if (!row.id || known.has(row.id)) return false;
      // This fetch already returned the chat on another checkout. The copy
      // here was only remembered, and painting it again is a second row.
      const home = fetchedAt.get(row.id);
      return !home || home === projectKey(key);
    });
    if (!listChanged && !fresh.length) continue;
    changed = true;
    next[key] = fresh.length ? [...fresh, ...refreshed] : refreshed;
  }
  return changed ? next : listed;
}

/** True once this folder's conversations have been published. An empty publish still counts. */
export function worktreeChatsKnown(path: string): boolean {
  return chats.has(projectKey(path));
}

/** True when this folder's published list already contains the chat. */
export function worktreeChatListed(path: string, id: string): boolean {
  const clean = id.trim();
  if (!clean) return false;
  return (chats.get(projectKey(path)) ?? []).some((row) => row.id === clean);
}

/**
 * Chats the open strip may drop. A checkout whose list has not arrived keeps every
 * tab already on the strip. Once it arrives, only the chats it still lists stay.
 */
export function keptTabChatIds(
  openPath: string,
  openChats: readonly { id: string }[],
  currentIds: readonly string[],
): Set<string> {
  const kept = new Set(openChats.map((row) => row.id));
  const rows = worktreeListsFor(openPath);
  if (!rows.length) return kept;
  let waiting = false;
  for (const row of rows) {
    const folder = projectKey(row.path);
    if (folder === projectKey(openPath)) continue;
    if (!worktreeChatsKnown(row.path)) {
      waiting = true;
      continue;
    }
    for (const chat of chats.get(folder) ?? []) kept.add(chat.id);
  }
  // One checkout is still loading. Hold the tabs already open until its list arrives.
  if (waiting) for (const id of currentIds) kept.add(id);
  return kept;
}

export function rememberTabTitle(id: string, title: string): void {
  const clean = title.trim();
  if (!id || !clean || clean === "Chat" || tabTitles.get(id) === clean) return;
  tabTitles.set(id, clean);
}

export function tabTitleFor(id: string): string {
  return tabTitles.get(id) ?? "";
}

/** Every conversation that belongs on this repo's tab strip, including linked checkouts. */
export function projectTabChats(workspace: string): ConversationSummary[] {
  const rows = worktreeListsFor(workspace);
  const keys = new Set((rows.length ? rows : [{ path: workspace }]).map((row) => projectKey(row.path)));
  const seen = new Set<string>();
  const out: ConversationSummary[] = [];
  for (const key of keys) {
    for (const chat of chats.get(key) ?? []) {
      if (seen.has(chat.id)) continue;
      seen.add(chat.id);
      out.push(chat);
    }
  }
  return out;
}

export function subscribeWorktreeLists(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type WorktreeChild = {
  path: string;
  name: string;
  branch: string;
};

export type WorktreeGroup<T extends ProjectRow = ProjectRow> = T & {
  children: WorktreeChild[];
};

/** Replace one repo's list and leave every other published repo alone. */
export function publishWorktreeList(workspace: string, rows: GitWorktree[]): void {
  const key = rows.length ? worktreeRepoKey(workspace, rows) : projectKey(workspace);
  const next: Record<string, GitWorktree[]> = {};
  for (const [stored, list] of lists) {
    if (stored === key) continue;
    if (list.some((row) => projectKey(row.path) === projectKey(workspace))) continue;
    next[stored] = list;
  }
  if (rows.length) next[key] = rows;
  publishWorktreeLists(next);
}

/** The folder the open tabs belong to. A linked checkout shares the main checkout's strip. */
export function tabProjectKey(path: string): string {
  return worktreeRepoKey(path, worktreeListsFor(path));
}

/**
 * One strip for the whole repo. Tabs saved under a linked checkout, or under the
 * folder before git answered, move onto the main checkout. The first copy wins.
 */
export function sharedRepoTabs<T>(tabs: Record<string, T>, lists: Record<string, GitWorktree[]>): Record<string, T> {
  const out: Record<string, T> = { ...tabs };
  for (const rows of Object.values(lists)) {
    if (!rows.length) continue;
    const repo = worktreeRepoKey(rows[0]?.path ?? "", rows);
    if (!repo) continue;
    for (const row of rows) {
      const key = projectKey(row.path);
      if (key === repo || !(key in out)) continue;
      if (!(repo in out)) out[repo] = out[key]!;
      delete out[key];
    }
  }
  return out;
}

export function worktreeRepoKey(path: string, worktrees: GitWorktree[] | null | undefined): string {
  const key = projectKey(path);
  if (!worktrees?.length) return key;
  const main = worktrees.find((row) => row.main) ?? worktrees[0];
  return main?.path ? projectKey(main.path) : key;
}

export type WorktreeChoice = {
  path: string;
  branch: string;
  name: string;
  current: boolean;
  main: boolean;
};

export type PullRequestChoice = {
  number: number;
  title: string;
  branch: string;
  url: string;
  /** Set when that pull request is already checked out in a worktree. */
  path: string;
  /** False for a request GitHub has closed or merged. */
  open: boolean;
  /** True when the open folder is this pull request's checkout. */
  current: boolean;
};

/** Label for the open checkout, plus every checkout of that repo. Empty when this folder is not one. */
export function worktreeChoices(workspace: string, worktrees: GitWorktree[] | null | undefined): {
  current: WorktreeChoice | null;
  rows: WorktreeChoice[];
} {
  if (!workspace || !worktrees?.length) return { current: null, rows: [] };
  const key = projectKey(workspace);
  if (!worktrees.some((row) => projectKey(row.path) === key)) return { current: null, rows: [] };
  const rows = worktrees
    .filter((row) => !row.bare)
    .map((row) => ({
      path: row.path,
      branch: row.detached ? "detached" : row.branch?.trim() || "detached",
      name: folderName(row.path),
      current: projectKey(row.path) === key,
      main: row.main,
    }));
  return { current: rows.find((row) => row.current) ?? null, rows };
}

/**
 * Pull requests for the menu. Open ones come first. A closed request stays in the list
 * so the menu can hide it until it is asked for.
 * A request whose branch is checked out keeps that path, so picking it just opens the folder.
 */
export function pullRequestChoices(
  requests: GitPullRequest[] | null | undefined,
  worktrees: GitWorktree[] | null | undefined,
  workspace = "",
): PullRequestChoice[] {
  const rows = (requests ?? []).filter((row) => row.number > 0);
  if (!rows.length) return [];
  const checked = new Map<string, string>();
  for (const tree of worktrees ?? []) {
    const branch = tree.branch?.trim();
    if (branch && !tree.bare) checked.set(branch, tree.path);
  }
  const seen = new Set<number>();
  const out: PullRequestChoice[] = [];
  for (const row of rows) {
    if (seen.has(row.number)) continue;
    seen.add(row.number);
    const branch = row.branch.trim() || `pr/${row.number}`;
    const path = checked.get(branch) ?? "";
    out.push({
      number: row.number,
      title: row.title.trim(),
      branch,
      url: row.url,
      path,
      open: row.open !== false,
      current: Boolean(path && workspace && projectKey(path) === projectKey(workspace)),
    });
  }
  return out.sort((a, b) => Number(b.open) - Number(a.open) || b.number - a.number);
}

const WORKTREE_NAME = /\{\{TwanAgent:([^}]*)\}\}/g;
/** Chats that already asked for a branch name, or already received one. */
const asked = new Set<string>();
const names = new Map<string, string>();

export function worktreeNameAsked(chatId: string): boolean {
  return Boolean(chatId) && asked.has(chatId);
}

export function markWorktreeNameAsked(chatId: string): void {
  if (chatId) asked.add(chatId);
}

export function worktreeNameForChat(chatId: string): string {
  return names.get(chatId) ?? "";
}

/** The name the model just returned, if this chat had not stored one yet. */
export function freshWorktreeName(chatId: string, name: string): string {
  const clean = worktreeNameFromSuggestion(name);
  if (!chatId || !clean || names.has(chatId)) return "";
  return clean;
}

/** Keep the last name a reply suggested for this chat. */
export function rememberWorktreeName(chatId: string, name: string): void {
  const clean = worktreeNameFromSuggestion(name);
  if (!chatId || !clean || names.get(chatId) === clean) return;
  names.set(chatId, clean);
  asked.add(chatId);
  revision += 1;
  for (const listener of listeners) listener();
}

/** Turn a model suggestion into a git branch. Empty when nothing usable is left. */
export function worktreeNameFromSuggestion(raw: string): string {
  let name = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  name = name.replace(/^refs\/heads\//i, "");
  name = name
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9./-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/\.+/g, ".")
    .replace(/\/+/g, "/")
    .replace(/^[-./]+|[-./]+$/g, "");
  if (!name || name === "." || name === ".." || name === "head") return "";
  if (/^[0-9a-f]{7,}$/.test(name)) return "";
  return name.slice(0, 60).replace(/[-./]+$/g, "");
}

/**
 * Pull `{{TwanAgent:name}}` out of a reply. The marker is not shown.
 * A missing marker leaves the text alone.
 */
/** Hide a marker that is still being typed. A finished marker is handled by takeWorktreeName. */
export function hideOpenWorktreeMarker(text: string): { text: string; pending: boolean } {
  const open = text.lastIndexOf("{{");
  if (open < 0) return { text, pending: false };
  const tail = text.slice(open);
  if (tail.includes("}}")) return { text, pending: false };
  if (!"{{TwanAgent:".startsWith(tail) && !tail.startsWith("{{TwanAgent:")) return { text, pending: false };
  return { text: text.slice(0, open).replace(/[ \t]+$/g, ""), pending: true };
}

export function takeWorktreeName(text: string): { text: string; name: string } {
  let name = "";
  const stripped = text.replace(WORKTREE_NAME, (_match, raw: string) => {
    if (!name) name = worktreeNameFromSuggestion(raw);
    return "";
  });
  if (stripped === text) return { text, name: "" };
  return { text: stripped.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), name };
}

/**
 * A checkout created before anyone named it.
 * The model replaces this once it returns `{{TwanAgent:name}}`.
 */
export function provisionalWorktreeName(seed = ""): string {
  const raw = seed.trim() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 12);
  return `wip-${slug || "new"}`;
}

/** A branch from the first thing the user asked, used when the model has not named one yet. */
export function worktreeNameFromPrompt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const words = flat.split(" ").slice(0, 6).join(" ");
  return worktreeNameFromSuggestion(words);
}

/**
 * Hidden instruction on the first user message of an unnamed checkout.
 * The last line is the only thing the app reads, so the model has to copy it.
 */
export function worktreeNamePrompt(asked: boolean): string {
  if (asked) return "";
  return [
    "Name a git branch for this request. Use lowercase words joined by hyphens, no spaces.",
    "End your reply with this line and nothing after it. Copy it exactly, with the name filled in:",
    "{{TwanAgent:branch-name}}",
  ].join("\n");
}

/** Placeholder branch from provisionalWorktreeName, before anyone has named the checkout. */
export function isProvisionalWorktreeBranch(branch: string | null | undefined): boolean {
  return /^wip-[a-z0-9]+$/.test((branch ?? "").trim());
}

/**
 * True only for a linked checkout that was created with no branch name.
 * The main checkout, a named worktree, and a detached head do not need one.
 */
export function worktreeAwaitingName(workspace: string): boolean {
  const row = worktreeForPath(workspace, worktreeListsFor(workspace));
  if (!row || row.main || row.bare || row.detached) return false;
  return isProvisionalWorktreeBranch(row.branch);
}

/**
 * Ask the model to name the branch on the first message of an unnamed new worktree.
 * A chat on the main checkout, or on a worktree that already has a name, is left as written.
 */
export function promptWithWorktreeName(
  text: string,
  history: readonly { role: string }[],
  chatId: string,
  workspace: string,
): string {
  if (!worktreeAwaitingName(workspace)) return text;
  const asked = worktreeNameAsked(chatId) || history.some((message) => message.role === "user");
  const line = worktreeNamePrompt(asked);
  if (!line) return text;
  markWorktreeNameAsked(chatId);
  return `${text}\n\n${line}`;
}

export function worktreeForPath(path: string, worktrees: readonly GitWorktree[] | null | undefined): GitWorktree | null {
  const key = projectKey(path);
  return worktrees?.find((row) => projectKey(row.path) === key) ?? null;
}

function childOf(row: GitWorktree): WorktreeChild {
  return {
    path: row.path,
    name: folderName(row.path),
    branch: row.detached ? "detached" : row.branch?.trim() || "detached",
  };
}

/** This chat's linked checkout, once an editing send created one. */
const chatCheckouts = new Map<string, string>();

export function chatCheckout(chatId: string): string {
  return chatCheckouts.get(chatId) ?? "";
}

export function rememberChatCheckout(chatId: string, path: string): void {
  if (chatId && path) chatCheckouts.set(chatId, path);
}

export function forgetChatCheckout(chatId: string): void {
  chatCheckouts.delete(chatId);
}

export type EditingWorktreeRequest = {
  workspace: string;
  permission: string;
  /** This chat's own checkout. The open folder is not one just because it is linked. */
  chatWorkspace?: string;
  /** A folder on another machine cannot grow a worktree here. */
  remote?: boolean;
};

export type EditingWorktreeDeps = {
  list: (workspace: string) => Promise<GitWorktree[]>;
  add: (workspace: string, branch: string) => Promise<GitWorktreeAdd>;
  /** Tests pin a branch. A send leaves this empty. */
  branch?: string;
};

export type EditingWorktreePlace = {
  workspace: string;
  created: boolean;
  worktrees: GitWorktree[];
};

/**
 * Folders to probe before an editing send creates a checkout.
 * A linked checkout wins over a main folder that may still hold a stale copy.
 */
export function chatLookupOrder(input: {
  open: string;
  remembered?: string;
  tabHome?: string;
  worktrees: readonly { path: string; main?: boolean; bare?: boolean }[];
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (path: string | undefined) => {
    const trimmed = path?.trim() ?? "";
    if (!trimmed) return;
    const key = projectKey(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  const trees = input.worktrees;
  if (input.remembered && isLinkedWorktreePath(input.remembered, trees)) add(input.remembered);
  if (input.tabHome && isLinkedWorktreePath(input.tabHome, trees)) add(input.tabHome);
  for (const row of trees) {
    if (row.main || row.bare) continue;
    add(row.path);
  }
  add(input.remembered);
  add(input.tabHome);
  for (const row of trees) add(row.path);
  add(input.open);
  return out;
}

export type StoredChatLink = {
  path: string;
  /** This checkout's chat list has been published, even if it is empty. */
  known: boolean;
  hasChat: boolean;
};

/**
 * Folder a send can use without listing git worktrees or probing the database.
 * Empty when the lists are missing or more than one checkout could own the row.
 * A remembered checkout is used only when a published list still has the chat.
 * One published linked copy wins over the open folder. The open folder wins
 * only when it lists the chat and every linked list is in and does not.
 */
export function storedChatFolder(input: {
  id: string;
  open: string;
  remembered?: string;
  openHasChat: boolean;
  listsLoaded: boolean;
  linked: readonly StoredChatLink[];
}): string {
  const id = input.id.trim();
  const open = input.open.trim();
  if (!id || !open) return "";
  const remembered = input.remembered?.trim() ?? "";
  const owners = input.linked.filter((row) => row.path.trim() && row.hasChat);
  if (remembered) {
    const same = (path: string) => projectKey(path) === projectKey(remembered);
    const hit = owners.find((row) => same(row.path));
    if (hit) return hit.path;
    if (
      input.openHasChat &&
      same(open) &&
      owners.length === 0 &&
      input.listsLoaded &&
      input.linked.every((row) => row.known)
    ) {
      return open;
    }
    return "";
  }
  if (owners.length === 1) return owners[0].path;
  if (owners.length > 1) return "";
  if (!input.openHasChat || !input.listsLoaded) return "";
  if (input.linked.some((row) => !row.known)) return "";
  return open;
}

/**
 * The first folder in `chatLookupOrder` whose probe succeeds.
 * One head read per linked checkout on a miss. A repo with many worktrees pays
 * that before the first editing send from main; a hit stops the scan.
 */
export async function findStoredChat(
  input: {
    id: string;
    open: string;
    remembered?: string;
    tabHome?: string;
    worktrees: readonly { path: string; main?: boolean; bare?: boolean }[];
  },
  probe: (path: string) => Promise<boolean>,
): Promise<string> {
  if (!input.id.trim()) return "";
  for (const path of chatLookupOrder(input)) {
    try {
      if (await probe(path)) return path;
    } catch {
      // Missing here. The row may still be on another checkout.
    }
  }
  return "";
}

/** Copy the record, then drop the source. An error from either step is the message. */
export async function moveChatRecord<T>(
  from: string,
  to: string,
  id: string,
  record: T,
  deps: {
    save: (workspace: string, record: T) => Promise<unknown>;
    remove: (workspace: string, id: string) => Promise<void>;
  },
): Promise<string> {
  try {
    await deps.save(to, record);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  try {
    await deps.remove(from, id);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

/**
 * Where this send runs. A message never creates a checkout. The worktree menu
 * and the model do that. A read-only send on someone else's checkout uses the
 * main folder. A remote folder, a folder that is not a git repo, and a chat
 * that already has its own linked checkout stay put.
 */
export async function placeEditingChat(
  request: EditingWorktreeRequest,
  deps: EditingWorktreeDeps,
): Promise<EditingWorktreePlace> {
  const workspace = request.workspace.trim();
  const known = request.chatWorkspace?.trim() ?? "";
  if (request.remote || !workspace) {
    return { workspace: known || workspace, created: false, worktrees: [] };
  }
  let listed = worktreeListsFor(workspace);
  if (!listed.length && known) listed = worktreeListsFor(known);
  if (!listed.length) {
    try {
      listed = await deps.list(workspace);
    } catch {
      // The row's folder is already known. A git error must not send the turn at the open checkout.
      return { workspace: known || workspace, created: false, worktrees: [] };
    }
  }
  if (known && (isLinkedWorktreePath(known, listed) || !listed.length)) {
    return { workspace: known, created: false, worktrees: listed };
  }
  const openLinked = isLinkedWorktreePath(workspace, listed);
  const mainPath = listed.find((row) => row.main)?.path ?? "";
  if (parsePermissionMode(request.permission) === "read-only") {
    return {
      workspace: openLinked ? mainPath || workspace : workspace,
      created: false,
      worktrees: listed,
    };
  }
  // A message does not check out a branch. Stay on the folder this chat already uses.
  return {
    workspace: known || workspace,
    created: false,
    worktrees: listed,
  };
}

/**
 * Nest linked worktrees under the main checkout. A checkout that is also a top-level
 * project is rendered only as a child. Projects with no worktree list stay as they are.
 */
export function groupProjectsByWorktree<T extends ProjectRow>(
  rows: T[],
  worktreesByPath: Record<string, GitWorktree[] | null | undefined>,
): WorktreeGroup<T>[] {
  const byPath = new Map(rows.map((row) => [projectKey(row.path), row]));
  const childrenOf = new Map<string, WorktreeChild[]>();

  for (const row of rows) {
    const list = worktreesByPath[projectKey(row.path)];
    if (!list?.length) continue;
    const main = list.find((item) => item.main) ?? list[0];
    if (!main) continue;
    const mainKey = projectKey(main.path);
    const linked = list.filter((item) => !item.main && !item.bare);
    if (!linked.length && projectKey(row.path) === mainKey) continue;
    const bucket = childrenOf.get(mainKey) ?? [];
    for (const item of linked) {
      const key = projectKey(item.path);
      if (bucket.some((child) => projectKey(child.path) === key)) continue;
      bucket.push(childOf(item));
    }
    childrenOf.set(mainKey, bucket);
  }

  // A linked checkout leaves the top level only when its main project is also listed.
  const claimed = new Set<string>();
  for (const [mainKey, children] of childrenOf) {
    if (!byPath.has(mainKey)) continue;
    for (const child of children) claimed.add(projectKey(child.path));
  }

  const seen = new Set<string>();
  const out: WorktreeGroup<T>[] = [];
  for (const row of rows) {
    const key = projectKey(row.path);
    if (claimed.has(key) || seen.has(key)) continue;
    seen.add(key);
    const list = worktreesByPath[key];
    const main = list?.find((item) => item.main);
    const mainKey = main ? projectKey(main.path) : key;
    const parent = mainKey !== key ? byPath.get(mainKey) : undefined;
    if (parent && !seen.has(projectKey(parent.path))) {
      seen.add(projectKey(parent.path));
      out.push({ ...parent, children: childrenOf.get(mainKey) ?? [] });
      continue;
    }
    const own = childrenOf.get(key) ?? [];
    const fromMain = mainKey !== key && !parent ? (childrenOf.get(mainKey) ?? []) : [];
    out.push({ ...row, children: own.length ? own : fromMain });
  }
  return out;
}
