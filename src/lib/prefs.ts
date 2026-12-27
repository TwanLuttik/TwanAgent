import type { SidebarChatHold, SidebarChatOrder } from "./all-projects.ts";
import { projectKey } from "./core.ts";
import type { MarkdownOpenMode } from "./editor";

export type { MarkdownOpenMode };

export const PREFS_EVENT = "twanagent-prefs";

const SPACE_CORNER_KEY = "twanagent.spaceCorner";
const SPACE_CORNER_SCENE_KEY = "twanagent.spaceCornerScene";
const SPACE_CORNER_IMAGE_KEY = "twanagent.spaceCornerImage";
const SPACE_CORNER_IMAGE_NAME_KEY = "twanagent.spaceCornerImageName";
const SPACE_CORNER_IMAGE_SIZE_KEY = "twanagent.spaceCornerImageSize";

export function loadSpaceCorner(): boolean {
  const raw = localStorage.getItem(SPACE_CORNER_KEY);
  return raw !== "off" && raw !== "0" && raw !== "false";
}

export function applySpaceCorner(on: boolean): void {
  document.documentElement.dataset.spaceCorner = on ? "on" : "off";
}

export function setSpaceCorner(on: boolean): void {
  localStorage.setItem(SPACE_CORNER_KEY, on ? "on" : "off");
  applySpaceCorner(on);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

export function loadSpaceCornerScene(): string {
  return localStorage.getItem(SPACE_CORNER_SCENE_KEY) ?? "";
}

export function setSpaceCornerScene(id: string): void {
  if (id) localStorage.setItem(SPACE_CORNER_SCENE_KEY, id);
  else localStorage.removeItem(SPACE_CORNER_SCENE_KEY);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

export type SpaceCornerImage = { path: string; name: string; width: number; height: number };

function positiveSize(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function loadSpaceCornerImage(): SpaceCornerImage | null {
  const path = localStorage.getItem(SPACE_CORNER_IMAGE_KEY)?.trim() ?? "";
  if (!path) return null;
  const name = localStorage.getItem(SPACE_CORNER_IMAGE_NAME_KEY)?.trim() || "Image";
  let width = 0;
  let height = 0;
  try {
    const raw = JSON.parse(localStorage.getItem(SPACE_CORNER_IMAGE_SIZE_KEY) ?? "");
    if (raw && typeof raw === "object") {
      width = positiveSize((raw as { width?: unknown }).width);
      height = positiveSize((raw as { height?: unknown }).height);
    }
  } catch {
    /* a missing size just keeps the default box until the image loads */
  }
  return { path, name, width, height };
}

export function setSpaceCornerImage(image: SpaceCornerImage | null): void {
  if (image?.path) {
    localStorage.setItem(SPACE_CORNER_IMAGE_KEY, image.path);
    localStorage.setItem(SPACE_CORNER_IMAGE_NAME_KEY, image.name || "Image");
    const width = positiveSize(image.width);
    const height = positiveSize(image.height);
    if (width && height) localStorage.setItem(SPACE_CORNER_IMAGE_SIZE_KEY, JSON.stringify({ width, height }));
    else localStorage.removeItem(SPACE_CORNER_IMAGE_SIZE_KEY);
  } else {
    localStorage.removeItem(SPACE_CORNER_IMAGE_KEY);
    localStorage.removeItem(SPACE_CORNER_IMAGE_NAME_KEY);
    localStorage.removeItem(SPACE_CORNER_IMAGE_SIZE_KEY);
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const WORKSPACE_KEY = "twanagent.workspace";
const CONVERSATION_KEY = "twanagent.conversation";
const OPEN_TABS_KEY = "twanagent.openTabs";
const ACTIVE_TAB_KEY = "twanagent.activeTab";
const DRAFTS_KEY = "twanagent.drafts";
const PASTES_KEY = "twanagent.pastes";

export type StoredPaste = { id: string; text: string };

const COMPOSER_DRAFT_WAIT = 200;
const pendingDrafts = new Map<string, string>();
const pendingPastes = new Map<string, StoredPaste[]>();
let composerFlushTimer: ReturnType<typeof setTimeout> | undefined;
let composerFlushAt = 0;
let composerHideBound = false;

function storedPastes(rows: unknown): StoredPaste[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (row): row is StoredPaste =>
      !!row &&
      typeof row === "object" &&
      typeof (row as StoredPaste).id === "string" &&
      typeof (row as StoredPaste).text === "string" &&
      (row as StoredPaste).text.length > 0,
  );
}

function readComposerPastes(): Record<string, StoredPaste[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(PASTES_KEY) ?? "");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, StoredPaste[]> = {};
    for (const [id, rows] of Object.entries(raw)) {
      const pastes = storedPastes(rows);
      if (pastes.length) out[id] = pastes;
    }
    return out;
  } catch {
    return {};
  }
}

function readComposerDrafts(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [id, text] of Object.entries(raw)) {
      if (typeof text === "string" && text) out[id] = text;
    }
    return out;
  } catch {
    return {};
  }
}

function armComposerFlush(wait = COMPOSER_DRAFT_WAIT): void {
  const delay = Math.max(0, wait);
  const due = Date.now() + delay;
  if (composerFlushTimer !== undefined && composerFlushAt <= due) return;
  if (composerFlushTimer !== undefined) clearTimeout(composerFlushTimer);
  composerFlushAt = due;
  composerFlushTimer = setTimeout(() => {
    composerFlushTimer = undefined;
    composerFlushAt = 0;
    flushComposerDrafts();
  }, delay);
}

function bindComposerFlush(): void {
  if (composerHideBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const flush = () => flushComposerDrafts();
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  composerHideBound = true;
}

export function loadComposerPastes(): Record<string, StoredPaste[]> {
  const out = readComposerPastes();
  for (const [id, pastes] of pendingPastes) {
    if (pastes.length) out[id] = pastes;
    else delete out[id];
  }
  return out;
}

export function saveComposerPastes(chatId: string, pastes: StoredPaste[]): void {
  if (!chatId) return;
  pendingPastes.set(chatId, pastes.map((row) => ({ id: row.id, text: row.text })));
  armComposerFlush();
  bindComposerFlush();
}

export function scheduleComposerPastes(chatId: string, pastes: StoredPaste[], wait = COMPOSER_DRAFT_WAIT): void {
  if (!chatId) return;
  pendingPastes.set(chatId, pastes.map((row) => ({ id: row.id, text: row.text })));
  armComposerFlush(wait);
  bindComposerFlush();
}

export function loadWorkspace(): string {
  return localStorage.getItem(WORKSPACE_KEY) ?? "";
}

export function saveWorkspace(path: string): void {
  if (path) localStorage.setItem(WORKSPACE_KEY, path);
  else localStorage.removeItem(WORKSPACE_KEY);
}

const RECENTS_KEY = "twanagent.recentWorkspaces";
const RECENTS_MAX = 20;

export function loadRecentWorkspaces(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "");
    if (!Array.isArray(raw)) return [];
    return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  } catch {
    return [];
  }
}

export function pushRecentWorkspace(path: string): string[] {
  const key = projectKey(path);
  // Another spelling of this folder is the same recent. Keeping both let the
  // lowercase one win the sidebar, then the canonical open left the file pane loading.
  const next = [path, ...loadRecentWorkspaces().filter((p) => projectKey(p) !== key)].slice(0, RECENTS_MAX);
  localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  return next;
}

export function removeRecentWorkspace(path: string): string[] {
  const key = projectKey(path);
  const next = loadRecentWorkspaces().filter((item) => projectKey(item) !== key);
  localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  return next;
}

export type ProjectPathMove = { from: string; to: string };

export function rewriteStoredProjectPaths(moves: ProjectPathMove[]): void {
  const map = new Map<string, string>();
  for (const move of moves) {
    if (!move.from || !move.to) continue;
    if (projectKey(move.from) === projectKey(move.to)) continue;
    map.set(projectKey(move.from), move.to);
  }
  if (map.size === 0) return;
  const remap = (path: string) => map.get(projectKey(path)) ?? path;

  const current = loadWorkspace();
  if (current) {
    const next = remap(current);
    if (next !== current) saveWorkspace(next);
  }

  const seen = new Set<string>();
  const recents: string[] = [];
  for (const path of loadRecentWorkspaces()) {
    const next = remap(path);
    const key = projectKey(next);
    if (seen.has(key)) continue;
    seen.add(key);
    recents.push(next);
  }
  localStorage.setItem(RECENTS_KEY, JSON.stringify(recents.slice(0, RECENTS_MAX)));

  let saved: Record<string, string> = {};
  try {
    const raw = JSON.parse(localStorage.getItem(CONVERSATION_KEY) ?? "");
    if (raw && typeof raw === "object") saved = raw as Record<string, string>;
  } catch {
    saved = {};
  }
  const nextSaved: Record<string, string> = {};
  for (const [path, id] of Object.entries(saved)) {
    if (typeof id !== "string" || !id) continue;
    const dest = remap(path);
    if (!nextSaved[dest]) nextSaved[dest] = id;
  }
  localStorage.setItem(CONVERSATION_KEY, JSON.stringify(nextSaved));

  const nextTabs = loadOpenTabs().map((item) => {
    if (item.kind === "chat") return { ...item, workspace: remap(item.workspace) };
    if (item.kind === "split") {
      return {
        ...item,
        workspaces: [remap(item.workspaces[0]), remap(item.workspaces[1])] as [string, string],
      };
    }
    return item;
  });
  if (nextTabs.length) localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(nextTabs));
  else localStorage.removeItem(OPEN_TABS_KEY);

  const collapsed = new Set(
    loadCollapsedProjects().map((key) => {
      const dest = map.get(projectKey(key));
      return dest ? projectKey(dest) : key;
    }),
  );
  saveCollapsedProjects([...collapsed]);

  const focus = loadSidebarFocus();
  if (focus) {
    const next = remap(focus);
    if (projectKey(next) !== projectKey(focus)) saveSidebarFocus(next);
  }

  const seenFavorites = new Set<string>();
  const favorites: string[] = [];
  for (const path of loadProjectFavorites()) {
    const next = remap(path);
    const key = projectKey(next);
    if (seenFavorites.has(key)) continue;
    seenFavorites.add(key);
    favorites.push(next);
  }
  saveProjectFavorites(favorites);

  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PROJECT_PATHS_EVENT));
  }
}

/** Fired after a saved project path is rewritten, so open sidebar state can follow it. */
export const PROJECT_PATHS_EVENT = "twanagent-project-paths";

export function loadComposerDrafts(): Record<string, string> {
  const out = readComposerDrafts();
  for (const [id, text] of pendingDrafts) {
    if (text) out[id] = text;
    else delete out[id];
  }
  return out;
}

export function saveComposerDraft(chatId: string, text: string): void {
  if (!chatId) return;
  pendingDrafts.set(chatId, text);
  armComposerFlush();
  bindComposerFlush();
}

export function scheduleComposerDraft(chatId: string, text: string, wait = COMPOSER_DRAFT_WAIT): void {
  if (!chatId) return;
  pendingDrafts.set(chatId, text);
  armComposerFlush(wait);
  bindComposerFlush();
}

export function flushComposerDrafts(): void {
  if (composerFlushTimer !== undefined) {
    clearTimeout(composerFlushTimer);
    composerFlushTimer = undefined;
    composerFlushAt = 0;
  }
  if (pendingDrafts.size) {
    const written = new Map(pendingDrafts);
    const all = readComposerDrafts();
    for (const [id, text] of written) {
      if (text) all[id] = text;
      else delete all[id];
    }
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(all));
    for (const [id, text] of written) {
      if (pendingDrafts.get(id) === text) pendingDrafts.delete(id);
    }
  }
  if (pendingPastes.size) {
    const written = new Map(pendingPastes);
    const all = readComposerPastes();
    for (const [id, pastes] of written) {
      if (pastes.length) all[id] = pastes;
      else delete all[id];
    }
    localStorage.setItem(PASTES_KEY, JSON.stringify(all));
    for (const [id, pastes] of written) {
      if (pendingPastes.get(id) === pastes) pendingPastes.delete(id);
    }
  }
}

/** The folder a saved tab already has for this chat. Empty when the tab has none. */
export function chatHomeFromTabs(chatId: string, tabs: readonly StoredTabItem[]): string {
  const id = chatId.trim();
  if (!id) return "";
  for (const tab of tabs) {
    if (tab.kind === "chat" && tab.id === id) return tab.workspace.trim();
    if (tab.kind === "split") {
      const index = tab.chatIds.indexOf(id);
      if (index === 0 || index === 1) return (tab.workspaces[index] ?? "").trim();
    }
  }
  return "";
}

export function loadConversation(workspace: string): string {
  try {
    const raw = JSON.parse(localStorage.getItem(CONVERSATION_KEY) ?? "");
    if (raw && typeof raw === "object") {
      const id = (raw as Record<string, unknown>)[workspace];
      return typeof id === "string" ? id : "";
    }
  } catch {
    /* ignore */
  }
  return "";
}

const MODEL_KEY = "twanagent.model";
const EFFORT_KEY = "twanagent.effort";
const CONTEXT_WINDOW_KEY = "twanagent.contextWindow";
const PERMISSION_KEY = "twanagent.permission";
const OPENAI_SPEED_KEY = "twanagent.openaiSpeed";

/**
 * The model id the picker offers today.
 * The MiniMax preview id was renamed. A saved choice maps to the current one,
 * so the composer does not fall back to another provider.
 */
export function currentModelId(id: string): string {
  const trimmed = id.trim();
  return trimmed === "MiniMax-M3.1-Flash-Preview" ? "MiniMax-M3.1-Flash" : trimmed;
}

export function loadModel(): string {
  return currentModelId(localStorage.getItem(MODEL_KEY) ?? "");
}

export function saveModel(id: string): void {
  localStorage.setItem(MODEL_KEY, id);
}

export function loadEffort(): string {
  return localStorage.getItem(EFFORT_KEY) ?? "";
}

export function loadContextWindow(): number {
  const raw = Number(localStorage.getItem(CONTEXT_WINDOW_KEY) ?? "");
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

export function saveContextWindow(tokens: number): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  localStorage.setItem(CONTEXT_WINDOW_KEY, String(Math.floor(tokens)));
}

export function saveEffort(id: string): void {
  localStorage.setItem(EFFORT_KEY, id);
}

export function loadPermission(): string {
  return localStorage.getItem(PERMISSION_KEY) ?? "";
}

export function loadOpenAiSpeed(): string {
  return localStorage.getItem(OPENAI_SPEED_KEY) ?? "";
}

export function saveOpenAiSpeed(id: string): void {
  localStorage.setItem(OPENAI_SPEED_KEY, id);
}

export function savePermission(id: string): void {
  localStorage.setItem(PERMISSION_KEY, id);
}

const PANE_WIDTH_KEY = "twanagent.paneWidth";
export const PANE_DEFAULT = 300;
export const PANE_MIN = 200;
export const PANE_MAX = 720;

export function clampPaneWidth(width: number): number {
  if (!Number.isFinite(width)) return PANE_DEFAULT;
  return Math.min(PANE_MAX, Math.max(PANE_MIN, Math.round(width)));
}

export function loadPaneWidth(): number {
  return clampPaneWidth(Number(localStorage.getItem(PANE_WIDTH_KEY)));
}

export function savePaneWidth(width: number): void {
  localStorage.setItem(PANE_WIDTH_KEY, String(clampPaneWidth(width)));
}

const SIDEBAR_WIDTH_KEY = "twanagent.sidebarWidth";
export const SIDEBAR_DEFAULT = 220;
export const SIDEBAR_MIN = 160;
export const SIDEBAR_MAX = 420;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT;
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width)));
}

export function loadSidebarWidth(): number {
  const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
  if (raw == null || raw === "") return SIDEBAR_DEFAULT;
  return clampSidebarWidth(Number(raw));
}

export function saveSidebarWidth(width: number): void {
  localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)));
}

const SIDEBAR_COLLAPSED_KEY = "twanagent.sidebarCollapsed";
const SIDEBAR_FOCUS_KEY = "twanagent.sidebarFocus";
const SIDEBAR_CHAT_ORDER_KEY = "twanagent.sidebarChatOrder";
const SIDEBAR_LIST_KEY = "twanagent.sidebarList";

/** Threads is one list of chats. Projects is the folder tree. */
export type SidebarList = "threads" | "projects";

export function loadSidebarList(): SidebarList {
  return localStorage.getItem(SIDEBAR_LIST_KEY) === "projects" ? "projects" : "threads";
}

export function saveSidebarList(list: SidebarList): void {
  localStorage.setItem(SIDEBAR_LIST_KEY, list === "projects" ? "projects" : "threads");
}

const SIDEBAR_RECENT_DAYS_KEY = "twanagent.sidebarRecentDays";
export const SIDEBAR_RECENT_DAYS_EVENT = "twanagent-sidebar-recent-days";
export const DEFAULT_SIDEBAR_RECENT_DAYS = 2;

/** The chat list never goes below a day or past a year. */
export function clampSidebarRecentDays(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SIDEBAR_RECENT_DAYS;
  return Math.min(365, Math.max(1, Math.round(value)));
}

export function loadSidebarRecentDays(): number {
  const raw = localStorage.getItem(SIDEBAR_RECENT_DAYS_KEY);
  if (raw == null || raw === "") return DEFAULT_SIDEBAR_RECENT_DAYS;
  return clampSidebarRecentDays(Number(raw));
}

export function saveSidebarRecentDays(days: number): void {
  localStorage.setItem(SIDEBAR_RECENT_DAYS_KEY, String(clampSidebarRecentDays(days)));
  window.dispatchEvent(new Event(SIDEBAR_RECENT_DAYS_EVENT));
}

const SIDEBAR_CHAT_HOLD_KEY = "twanagent.sidebarChatHold";
export const SIDEBAR_CHAT_HOLD_EVENT = "twanagent-sidebar-chat-hold";

const EMPTY_CHAT_HOLD: SidebarChatHold = { stay: [], returned: {}, parked: {} };
let chatHoldRaw: string | null = null;
let chatHoldCache: SidebarChatHold = EMPTY_CHAT_HOLD;

/** The same object until the saved hold changes, so a sidebar subscription can read it. */
export function loadSidebarChatHold(): SidebarChatHold {
  let raw = "";
  try {
    raw = localStorage.getItem(SIDEBAR_CHAT_HOLD_KEY) ?? "";
  } catch {
    raw = "";
  }
  if (raw === chatHoldRaw) return chatHoldCache;
  chatHoldRaw = raw;
  chatHoldCache = raw ? parseSidebarChatHold(raw) : EMPTY_CHAT_HOLD;
  return chatHoldCache;
}

export function saveSidebarChatHold(hold: SidebarChatHold): void {
  const raw = JSON.stringify({
    stay: hold.stay,
    returned: hold.returned,
    parked: hold.parked,
  });
  try {
    localStorage.setItem(SIDEBAR_CHAT_HOLD_KEY, raw);
  } catch {
    // The list still updates for this session.
  }
  chatHoldCache = hold;
  chatHoldRaw = raw;
  window.dispatchEvent(new Event(SIDEBAR_CHAT_HOLD_EVENT));
}

export function subscribeSidebarChatHold(onChange: () => void): () => void {
  const notify = () => onChange();
  window.addEventListener(SIDEBAR_CHAT_HOLD_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(SIDEBAR_CHAT_HOLD_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
}

function parseSidebarChatHold(raw: string): SidebarChatHold {
  try {
    const parsed = JSON.parse(raw) as { stay?: unknown; returned?: unknown; parked?: unknown };
    return {
      stay: stringList(parsed.stay),
      returned: numberMap(parsed.returned),
      parked: numberMap(parsed.parked),
    };
  } catch {
    return EMPTY_CHAT_HOLD;
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function numberMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  const next: Record<string, number> = {};
  for (const [id, stamp] of Object.entries(value)) {
    if (!id.trim() || typeof stamp !== "number" || !Number.isFinite(stamp)) continue;
    next[id] = stamp;
  }
  return next;
}

/** Manual is the stored place. Finished is newest update first. */
export function loadSidebarChatOrder(): SidebarChatOrder {
  return localStorage.getItem(SIDEBAR_CHAT_ORDER_KEY) === "finished" ? "finished" : "manual";
}

export function saveSidebarChatOrder(order: SidebarChatOrder): void {
  localStorage.setItem(SIDEBAR_CHAT_ORDER_KEY, order === "finished" ? "finished" : "manual");
}
const PANE_COLLAPSED_KEY = "twanagent.paneCollapsed";

/** Empty means the sidebar lists every project. */
export function loadSidebarFocus(): string {
  return localStorage.getItem(SIDEBAR_FOCUS_KEY)?.trim() ?? "";
}

export function saveSidebarFocus(path: string): void {
  const next = path.trim();
  if (next) localStorage.setItem(SIDEBAR_FOCUS_KEY, next);
  else localStorage.removeItem(SIDEBAR_FOCUS_KEY);
}

const SIDEBAR_FAVORITES_KEY = "twanagent.sidebarFavorites";

/** Project paths the sidebar keeps at the top. */
export function loadProjectFavorites(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(SIDEBAR_FAVORITES_KEY) ?? "");
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveProjectFavorites(paths: readonly string[]): void {
  localStorage.setItem(SIDEBAR_FAVORITES_KEY, JSON.stringify(paths));
}

function loadCollapsedFlag(key: string): boolean {
  const raw = localStorage.getItem(key);
  return raw === "on" || raw === "1" || raw === "true";
}

export function loadSidebarCollapsed(): boolean {
  return loadCollapsedFlag(SIDEBAR_COLLAPSED_KEY);
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "on" : "off");
}

export function loadPaneCollapsed(): boolean {
  return loadCollapsedFlag(PANE_COLLAPSED_KEY);
}

export function savePaneCollapsed(collapsed: boolean): void {
  localStorage.setItem(PANE_COLLAPSED_KEY, collapsed ? "on" : "off");
}

const MARKDOWN_OPEN_KEY = "twanagent.markdownOpen";

export function loadMarkdownOpenMode(): MarkdownOpenMode {
  return localStorage.getItem(MARKDOWN_OPEN_KEY) === "viewer" ? "viewer" : "editor";
}

export function saveMarkdownOpenMode(mode: MarkdownOpenMode): void {
  localStorage.setItem(MARKDOWN_OPEN_KEY, mode);
}

export type GitChangesView = "list" | "tree";

const GIT_CHANGES_VIEW_KEY = "twanagent.gitChangesView";

export function loadGitChangesView(): GitChangesView {
  return localStorage.getItem(GIT_CHANGES_VIEW_KEY) === "tree" ? "tree" : "list";
}

export function saveGitChangesView(view: GitChangesView): void {
  localStorage.setItem(GIT_CHANGES_VIEW_KEY, view);
}

const FILE_HOVER_CARD_KEY = "twanagent.fileHoverCard";

export function loadFileHoverCard(): boolean {
  const raw = localStorage.getItem(FILE_HOVER_CARD_KEY);
  return raw !== "off" && raw !== "0" && raw !== "false";
}

export function applyFileHoverCard(on: boolean): void {
  document.documentElement.dataset.fileHoverCard = on ? "on" : "off";
}

export function setFileHoverCard(on: boolean): void {
  localStorage.setItem(FILE_HOVER_CARD_KEY, on ? "on" : "off");
  applyFileHoverCard(on);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const ALL_PROJECTS_COLLAPSED_KEY = "twanagent.allProjects.collapsed";

export function loadCollapsedProjects(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(ALL_PROJECTS_COLLAPSED_KEY) ?? "");
    if (!Array.isArray(raw)) return [];
    return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveCollapsedProjects(keys: string[]): void {
  localStorage.setItem(ALL_PROJECTS_COLLAPSED_KEY, JSON.stringify(keys));
}

const FILE_TREE_OPEN_KEY = "twanagent.fileTreeOpen";
const FILE_TREE_OPEN_MAX = 80;

export function loadOpenFileTree(workspace: string): string[] {
  if (!workspace) return [];
  try {
    const raw = JSON.parse(localStorage.getItem(FILE_TREE_OPEN_KEY) ?? "");
    if (!raw || typeof raw !== "object") return [];
    const rows = (raw as Record<string, unknown>)[projectKey(workspace)];
    if (!Array.isArray(rows)) return [];
    return rows.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

export function saveOpenFileTree(workspace: string, paths: string[]): void {
  if (!workspace) return;
  let all: Record<string, string[]> = {};
  try {
    const raw = JSON.parse(localStorage.getItem(FILE_TREE_OPEN_KEY) ?? "");
    if (raw && typeof raw === "object") all = raw as Record<string, string[]>;
  } catch {
    all = {};
  }
  const key = projectKey(workspace);
  const next = [...new Set(paths.filter((path) => path !== ""))].slice(0, FILE_TREE_OPEN_MAX);
  if (next.length === 0) delete all[key];
  else all[key] = next;
  localStorage.setItem(FILE_TREE_OPEN_KEY, JSON.stringify(all));
}

const LIVE_SOCKET_DEBUG_KEY = "twanagent.liveSocketDebug";

export function loadLiveSocketDebug(): boolean {
  const raw = localStorage.getItem(LIVE_SOCKET_DEBUG_KEY);
  return raw === "on" || raw === "1" || raw === "true";
}

export function setLiveSocketDebug(on: boolean): void {
  localStorage.setItem(LIVE_SOCKET_DEBUG_KEY, on ? "on" : "off");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const PERF_OVERLAY_KEY = "twanagent.perfOverlay";

export function loadPerfOverlay(): boolean {
  const raw = localStorage.getItem(PERF_OVERLAY_KEY);
  return raw === "on" || raw === "1" || raw === "true";
}

export function setPerfOverlay(on: boolean): void {
  localStorage.setItem(PERF_OVERLAY_KEY, on ? "on" : "off");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const WRAP_LINES_KEY = "twanagent.wrapLines";

/** Soft-wrap long editor lines so they stay in view. Off by default. */
export function loadWrapLines(): boolean {
  const raw = localStorage.getItem(WRAP_LINES_KEY);
  return raw === "on" || raw === "1" || raw === "true";
}

export function setWrapLines(on: boolean): void {
  localStorage.setItem(WRAP_LINES_KEY, on ? "on" : "off");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

export type SidebarAccountUsageMode = "full" | "minimized" | "off";

const SIDEBAR_ACCOUNT_USAGE_KEY = "twanagent.sidebarAccountUsage";

/** How the Grok, Claude, and MiniMax meters render under the sidebar Usage button. */
export function loadSidebarAccountUsage(): SidebarAccountUsageMode {
  const raw = localStorage.getItem(SIDEBAR_ACCOUNT_USAGE_KEY);
  if (raw === "minimized" || raw === "off") return raw;
  return "full";
}

export function saveSidebarAccountUsage(mode: SidebarAccountUsageMode): void {
  localStorage.setItem(SIDEBAR_ACCOUNT_USAGE_KEY, mode);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

export type ScreenshotSize = "small" | "medium" | "large";

const SCREENSHOT_SIZE_KEY = "twanagent.screenshotSize";

/** How big a page shot is in the chat. Medium is the default, larger than the old chip. */
export function loadScreenshotSize(): ScreenshotSize {
  const raw = localStorage.getItem(SCREENSHOT_SIZE_KEY);
  if (raw === "small" || raw === "large") return raw;
  return "medium";
}

export function setScreenshotSize(size: ScreenshotSize): void {
  localStorage.setItem(SCREENSHOT_SIZE_KEY, size);
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const DESIGN_V2_KEY = "twanagent.designV2";

/** Choice buttons on a reply that ends in A, B, C. Off until turned on in Appearance. */
export function loadDesignV2(): boolean {
  const raw = localStorage.getItem(DESIGN_V2_KEY);
  return raw === "on" || raw === "1" || raw === "true";
}

export function setDesignV2(on: boolean): void {
  localStorage.setItem(DESIGN_V2_KEY, on ? "on" : "off");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

const EXPAND_EDITS_KEY = "twanagent.expandEdits";

export function loadExpandEdits(): boolean {
  const raw = localStorage.getItem(EXPAND_EDITS_KEY);
  return raw === "on" || raw === "1" || raw === "true";
}

export function setExpandEdits(on: boolean): void {
  localStorage.setItem(EXPAND_EDITS_KEY, on ? "on" : "off");
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PREFS_EVENT));
}

export function subscribePrefs(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener(PREFS_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(PREFS_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** One open conversation tab, or two chats kept side by side. A chat remembers its project. */
export type StoredTabItem =
  | { kind: "chat"; id: string; workspace: string }
  | { kind: "code" }
  | {
      kind: "split";
      id: string;
      chatIds: [string, string];
      workspaces: [string, string];
      activePane: 0 | 1;
      leftShare: number;
    };

/** The open strip. One list for every project. An older per-project map is folded in once. */
export function loadOpenTabs(): StoredTabItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(OPEN_TABS_KEY) ?? "");
    if (Array.isArray(raw)) return storedTabItems(raw, "");
    if (!raw || typeof raw !== "object") return [];
    const out: StoredTabItem[] = [];
    const seen = new Set<string>();
    for (const [path, items] of Object.entries(raw as Record<string, unknown>)) {
      for (const tab of storedTabItems(items, path)) {
        const ids = storedTabIds(tab);
        if (ids.some((id) => seen.has(id))) continue;
        ids.forEach((id) => seen.add(id));
        out.push(tab);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function saveOpenTabs(items: StoredTabItem[]): void {
  const tabs = storedTabItems(items, "");
  if (tabs.length) localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(tabs));
  else localStorage.removeItem(OPEN_TABS_KEY);
}

/** The selected tab, keyed like `chat:<id>`, `split:<id>`, or `code`. */
export function loadActiveTab(): string {
  try {
    const raw = JSON.parse(localStorage.getItem(ACTIVE_TAB_KEY) ?? "");
    if (typeof raw === "string") return raw.trim();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
    const entries = Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string" && Boolean(entry[1].trim()),
    );
    if (!entries.length) return "";
    const current = projectKey(loadWorkspace());
    const match = current ? entries.find(([path]) => projectKey(path) === current) : undefined;
    return (match ?? entries[0])?.[1] ?? "";
  } catch {
    return "";
  }
}

export function saveActiveTab(key: string): void {
  if (key.trim()) localStorage.setItem(ACTIVE_TAB_KEY, JSON.stringify(key));
  else localStorage.removeItem(ACTIVE_TAB_KEY);
}

function storedTabIds(tab: StoredTabItem): string[] {
  if (tab.kind === "chat") return [tab.id];
  if (tab.kind === "code") return ["code"];
  return tab.chatIds;
}

function storedTabItems(items: unknown, fallbackWorkspace: string): StoredTabItem[] {
  if (!Array.isArray(items)) return [];
  const out: StoredTabItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const tab = storedTabItem(item, fallbackWorkspace);
    if (!tab) continue;
    const ids = storedTabIds(tab);
    if (ids.some((id) => seen.has(id))) continue;
    ids.forEach((id) => seen.add(id));
    out.push(tab);
  }
  return out;
}

function storedWorkspaces(value: unknown, fallback: string): [string, string] {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
    return [value[0].trim() || fallback, value[1].trim() || fallback];
  }
  return [fallback, fallback];
}

function storedTabItem(item: unknown, fallbackWorkspace: string): StoredTabItem | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Partial<StoredTabItem> & { chatIds?: unknown; leftShare?: unknown; workspace?: unknown; workspaces?: unknown };
  if (row.kind === "chat" && typeof row.id === "string" && row.id.trim()) {
    const workspace = typeof row.workspace === "string" && row.workspace.trim() ? row.workspace : fallbackWorkspace;
    return { kind: "chat", id: row.id, workspace };
  }
  if (row.kind === "code") return { kind: "code" };
  if (row.kind !== "split" || typeof row.id !== "string" || !row.id.trim()) return null;
  if (!Array.isArray(row.chatIds) || row.chatIds.length !== 2) return null;
  const [left, right] = row.chatIds;
  if (typeof left !== "string" || typeof right !== "string" || !left.trim() || !right.trim() || left === right) {
    return null;
  }
  const pane = row.activePane === 1 ? 1 : 0;
  const share = typeof row.leftShare === "number" && Number.isFinite(row.leftShare) ? row.leftShare : 0.5;
  return {
    kind: "split",
    id: row.id,
    chatIds: [left, right],
    workspaces: storedWorkspaces(row.workspaces, fallbackWorkspace),
    activePane: pane,
    leftShare: share,
  };
}

/** Drop this folder's last-chat pointer when that chat just left. */
export function clearFolderChatPointer(workspace: string, id: string): void {
  if (!workspace || !id) return;
  if (loadConversation(workspace) === id) saveConversation(workspace, "");
}

export function saveConversation(workspace: string, id: string): void {
  let all: Record<string, string> = {};
  try {
    const raw = JSON.parse(localStorage.getItem(CONVERSATION_KEY) ?? "");
    if (raw && typeof raw === "object") all = raw as Record<string, string>;
  } catch {
    all = {};
  }
  if (id) all[workspace] = id;
  else delete all[workspace];
  localStorage.setItem(CONVERSATION_KEY, JSON.stringify(all));
}
