/** Browser tabs, settings, and saved pages, shared by the pane, the tab bar, and Settings. */
import { useSyncExternalStore } from "react";
import {
  blurBrowser,
  closeBrowserTab,
  closeOtherBrowserTabs,
  emptyBrowser,
  newBrowserTab,
  restoreBrowserTabs,
  saveBrowserTabs,
  type BrowserState,
  type BrowserTab,
} from "./browser.ts";
import {
  BROWSER_BOOKMARKS_KEY,
  BROWSER_HISTORY_KEY,
  BROWSER_PREFS_KEY,
  BROWSER_TABS_KEY,
  forgetSaved,
  parseBrowserPrefs,
  parseSavedPages,
  recordVisit,
  retitleSaved,
  toggleBookmark,
  type BrowserPrefs,
  type SavedPage,
} from "./browser-prefs.ts";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage is full or off. The value still holds for this session.
  }
}

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  const get = () => value;
  return {
    get,
    subscribe,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      listeners.forEach((fn) => fn());
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}

const prefs = store<BrowserPrefs>(parseBrowserPrefs(read(BROWSER_PREFS_KEY)));
const history = store<SavedPage[]>(parseSavedPages(read(BROWSER_HISTORY_KEY)));
const bookmarks = store<SavedPage[]>(parseSavedPages(read(BROWSER_BOOKMARKS_KEY)));

const keepsTabs = (p: BrowserPrefs) => p.restoreTabs && !p.privateMode;
const tabs = store<BrowserState>(keepsTabs(prefs.get()) ? restoreBrowserTabs(read(BROWSER_TABS_KEY)) : emptyBrowser());

export const browserPrefs = prefs.get;
export const useBrowserPrefs = prefs.use;
export const onBrowserPrefs = prefs.subscribe;
export const useBrowserHistory = history.use;
export const useBookmarks = bookmarks.use;
export const browserTabs = tabs.get;
export const useBrowserTabs = tabs.use;

function saveTabs() {
  write(BROWSER_TABS_KEY, keepsTabs(prefs.get()) ? saveBrowserTabs(tabs.get()) : null);
}

export function saveBrowserPrefs(patch: Partial<BrowserPrefs>) {
  const before = prefs.get();
  const next = { ...before, ...patch };
  prefs.set(next);
  write(BROWSER_PREFS_KEY, JSON.stringify(next));
  if (keepsTabs(before) !== keepsTabs(next)) saveTabs();
}

export function updateBrowser(change: (state: BrowserState) => BrowserState) {
  const before = tabs.get();
  const next = change(before);
  if (next === before) return;
  tabs.set(next);
  if (next.tabs !== before.tabs && keepsTabs(prefs.get())) saveTabs();
}

/** A chat or file is coming forward. A browser beside the chat stays where it is. */
export function leaveBrowser() {
  if (browserPrefs().layout !== "side") updateBrowser(blurBrowser);
}

let closed: BrowserTab[] = [];

function remember(before: BrowserState) {
  const open = new Set(tabs.get().tabs.map((tab) => tab.id));
  closed = [...closed, ...before.tabs.filter((tab) => tab.url && !open.has(tab.id))].slice(-20);
}

export function closeTab(id: string) {
  const before = tabs.get();
  updateBrowser((state) => closeBrowserTab(state, id));
  remember(before);
}

export function closeOtherTabs(id: string) {
  const before = tabs.get();
  updateBrowser((state) => closeOtherBrowserTabs(state, id));
  remember(before);
}

export function closeAllTabs() {
  const before = tabs.get();
  updateBrowser(emptyBrowser);
  remember(before);
}

export const canReopenTab = () => closed.length > 0;

export function reopenTab(): boolean {
  const tab = closed.pop();
  if (!tab) return false;
  updateBrowser((state) => newBrowserTab(state, tab.url));
  return true;
}

function setHistory(next: SavedPage[]) {
  if (next === history.get()) return;
  history.set(next);
  write(BROWSER_HISTORY_KEY, next.length ? JSON.stringify(next) : null);
}

function setBookmarks(next: SavedPage[]) {
  if (next === bookmarks.get()) return;
  bookmarks.set(next);
  write(BROWSER_BOOKMARKS_KEY, next.length ? JSON.stringify(next) : null);
}

export function noteVisit(url: string, title: string) {
  const p = prefs.get();
  if (p.history && !p.privateMode) setHistory(recordVisit(history.get(), url, title, Date.now()));
}

export function noteTitle(url: string, title: string) {
  if (prefs.get().history && !prefs.get().privateMode) setHistory(retitleSaved(history.get(), url, title));
  const mark = bookmarks.get().find((row) => row.url === url);
  if (mark && !mark.title) setBookmarks(retitleSaved(bookmarks.get(), url, title));
}

export const forgetVisit = (url: string) => setHistory(forgetSaved(history.get(), url));
export const clearHistory = () => setHistory([]);
export const flipBookmark = (url: string, title: string) => setBookmarks(toggleBookmark(bookmarks.get(), url, title, Date.now()));
export const renameBookmark = (url: string, title: string) => setBookmarks(retitleSaved(bookmarks.get(), url, title));
export const removeBookmark = (url: string) => setBookmarks(forgetSaved(bookmarks.get(), url));
