/** The native page behind each tab. Calls for one page run in the order they were made. */
import { useSyncExternalStore } from "react";
import { isLocalUrl, leaveStartPage, pageKey, returnToStartPage, setBrowserPage, type BrowserTab } from "./browser.ts";
import { stepZoom } from "./browser-prefs.ts";
import { browserPrefs, browserTabs, noteTitle, noteVisit, updateBrowser } from "./browser-store.ts";
import * as api from "./tauri-api/browser.ts";

export type PagePhase = "idle" | "loading" | "ready" | "failed";

export type PageStatus = {
  phase: PagePhase;
  /** The native page exists. */
  open: boolean;
  error: string;
  progress: number;
  back: boolean;
  forward: boolean;
  zoom: number;
  /** Width in points for checking a narrow layout. 0 fills the pane. */
  width: number;
};

export type BrowserNotice = {
  tone: "info" | "ok" | "err";
  text: string;
  action?: { label: string; run: () => void };
};

type Live = {
  /** A native page exists or is being made. */
  open: boolean;
  /** Bumped by each navigation, so a slow check cannot undo a newer one. */
  turn: number;
  /** A navigation the native page has not been given yet. */
  pending: boolean;
  queue: Promise<unknown>;
  visited: string;
  placed: string;
};

const live = new Map<string, Live>();
const statuses = new Map<string, PageStatus>();
const listeners = new Set<() => void>();
let notice: BrowserNotice | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let ready: Promise<unknown> = Promise.resolve();

const closing = new Map<string, Promise<unknown>>();

const idle: PageStatus = { phase: "idle", open: false, error: "", progress: 0, back: false, forward: false, zoom: 1, width: 0 };

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const changed = () => listeners.forEach((fn) => fn());
const quiet = () => undefined;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const pageStatus = (id: string): PageStatus => statuses.get(id) ?? idle;

export function usePageStatus(id: string): PageStatus {
  return useSyncExternalStore(subscribe, () => pageStatus(id));
}

function patch(id: string, next: Partial<PageStatus>) {
  const now = pageStatus(id);
  if ((Object.keys(next) as (keyof PageStatus)[]).every((key) => now[key] === next[key])) return;
  statuses.set(id, { ...now, ...next });
  changed();
}

export const useBrowserNotice = () => useSyncExternalStore(subscribe, () => notice);

export function showNotice(next: BrowserNotice | null, ms = 5000) {
  clearTimeout(noticeTimer);
  notice = next;
  if (next && ms) noticeTimer = setTimeout(() => showNotice(null), ms);
  changed();
}

export const failNotice = (err: unknown) => showNotice({ tone: "err", text: errorText(err) });

/** Drops pages left over from before the window reloaded. */
export function resetPages() {
  if (live.size) return;
  ready = api.browserReset().catch(quiet);
}

const tabOf = (id: string): BrowserTab | undefined => browserTabs().tabs.find((tab) => tab.id === id);

function entry(id: string): Live {
  let page = live.get(id);
  if (!page) {
    page = { open: false, turn: 0, pending: false, queue: closing.get(id) ?? ready, visited: "", placed: "" };
    live.set(id, page);
    patch(id, { zoom: browserPrefs().zoom });
  }
  return page;
}

function enqueue<T>(page: Live, work: () => Promise<T>): Promise<T> {
  const run = page.queue.then(work);
  page.queue = run.catch(quiet);
  return run;
}

/** Runs on the native page once it exists. */
export function onPage<T>(id: string, work: () => Promise<T>): Promise<T | undefined> {
  const page = live.get(id);
  if (!page?.open) return Promise.resolve(undefined);
  return enqueue(page, work);
}

export const pageIsOpen = (id: string) => Boolean(live.get(id)?.open);

async function load(id: string, url: string) {
  const page = entry(id);
  const turn = ++page.turn;
  page.pending = true;
  patch(id, { phase: "loading", error: "", progress: 0.1 });
  if (isLocalUrl(url)) {
    const up = await api.browserReachable(url).catch(() => true);
    if (live.get(id) !== page || page.turn !== turn) return;
    if (up === false) {
      page.pending = false;
      patch(id, { phase: "failed", error: `Nothing is running at ${new URL(url).host}. Start the server and try again.` });
      return;
    }
  }
  try {
    if (page.open) {
      await enqueue(page, () => api.browserGo(id, url));
    } else {
      page.open = true;
      page.placed = "";
      const options = { private: browserPrefs().privateMode, zoom: pageStatus(id).zoom };
      await enqueue(page, () => api.browserOpen(id, url, options)).catch((err) => {
        page.open = false;
        throw err;
      });
      if (live.get(id) === page) patch(id, { open: true });
    }
  } catch (err) {
    if (live.get(id) === page && page.turn === turn) patch(id, { phase: "failed", error: errorText(err) });
  } finally {
    if (page.turn === turn) page.pending = false;
  }
}

/** Pages load the first time their tab is shown. */
export function ensurePage(tab: BrowserTab) {
  if (tab.url && !live.has(tab.id)) void load(tab.id, tab.url);
}

export function goTo(id: string, url: string) {
  const tab = tabOf(id);
  if (!tab) return;
  updateBrowser((state) => (tab.url ? setBrowserPage(state, id, { url, title: "" }) : leaveStartPage(state, id, url)));
  void load(id, url);
}

function drop(id: string) {
  const page = live.get(id);
  if (!page) return;
  live.delete(id);
  statuses.delete(id);
  if (page.open) void enqueue(page, () => api.browserClose(id)).catch(quiet);
  const done = page.queue;
  closing.set(id, done);
  void done.then(() => {
    if (closing.get(id) === done) closing.delete(id);
  });
  changed();
}

export function prunePages(tabs: BrowserTab[]) {
  const keep = new Set(tabs.map((tab) => tab.id));
  for (const id of [...live.keys()]) if (!keep.has(id)) drop(id);
}

/** Closes every native page but keeps the tabs, which load again when shown. */
export function unloadPages() {
  for (const id of [...live.keys()]) drop(id);
}

export function canGoBack(tab: BrowserTab, status: PageStatus): boolean {
  return Boolean(tab.url) && (status.back || Boolean(tab.fromStart) || (status.phase === "failed" && pageIsOpen(tab.id)));
}

export function goBack(id: string) {
  const tab = tabOf(id);
  const page = live.get(id);
  if (!tab || !page) return;
  const status = pageStatus(id);
  if (status.phase === "failed" && page.open) {
    // The address that failed never replaced the page underneath.
    page.turn++;
    patch(id, { phase: "ready", error: "" });
    void syncPage(id);
  } else if (status.back) {
    void onPage(id, () => api.browserBack(id)).then(() => syncSoon(id), failNotice);
  } else if (tab.fromStart) {
    drop(id);
    updateBrowser((state) => returnToStartPage(state, id));
  }
}

export function goForward(id: string) {
  void onPage(id, () => api.browserForward(id)).then(() => syncSoon(id), failNotice);
}

export function reloadPage(id: string, hard = false) {
  const tab = tabOf(id);
  const page = live.get(id);
  if (!tab?.url) return;
  if (!page?.open || pageStatus(id).phase === "failed") {
    void load(id, tab.url);
    return;
  }
  patch(id, { phase: "loading", progress: 0.1 });
  void onPage(id, () => (hard ? api.browserAct(id, "hard-reload") : api.browserReload(id))).then(() => syncSoon(id), failNotice);
}

export function stopPage(id: string) {
  const page = live.get(id);
  if (!page) return;
  if (!page.open) {
    page.turn++;
    patch(id, { phase: "failed", error: "Loading was stopped." });
    return;
  }
  patch(id, { phase: "ready", progress: 1 });
  void onPage(id, () => api.browserAct(id, "stop")).catch(quiet);
}

export function zoomPage(id: string, direction: 1 | -1 | 0) {
  if (!live.has(id)) return;
  const zoom = direction === 0 ? browserPrefs().zoom : stepZoom(pageStatus(id).zoom, direction);
  patch(id, { zoom });
  void onPage(id, () => api.browserZoom(id, zoom)).catch(quiet);
}

export function applyDefaultZoom(zoom: number) {
  for (const id of live.keys()) {
    patch(id, { zoom });
    void onPage(id, () => api.browserZoom(id, zoom)).catch(quiet);
  }
}

export const setPageWidth = (id: string, width: number) => patch(id, { width });

export function placePage(id: string, box: { x: number; y: number; width: number; height: number } | null) {
  const page = live.get(id);
  if (!page?.open) return;
  const key = box ? `${box.x},${box.y},${box.width},${box.height}` : "hidden";
  if (page.placed === key) return;
  page.placed = key;
  const at = box ?? { x: 0, y: 0, width: 0, height: 0 };
  void enqueue(page, () => api.browserPlace(id, at.x, at.y, at.width, at.height, Boolean(box))).catch(() => {
    page.placed = "";
  });
}

function visit(id: string, page: Live) {
  const tab = tabOf(id);
  if (!tab?.url) return;
  const key = pageKey(tab.url);
  if (page.visited === key) {
    if (tab.title) noteTitle(tab.url, tab.title);
    return;
  }
  page.visited = key;
  noteVisit(tab.url, tab.title);
}

/** A load started or finished. */
export function pageMoved(id: string, url: string, loading: boolean) {
  const page = live.get(id);
  if (!page?.open || pageStatus(id).phase === "failed") return;
  const tab = tabOf(id);
  const moved = tab && pageKey(tab.url) !== pageKey(url);
  updateBrowser((state) => setBrowserPage(state, id, loading && moved ? { url, title: "" } : { url }));
  patch(id, loading ? { phase: "loading", progress: Math.max(pageStatus(id).progress % 1, 0.3) } : { phase: "ready", progress: 1 });
  if (!loading) visit(id, page);
  void syncPage(id);
}

export function pageTitled(id: string, title: string) {
  const page = live.get(id);
  const tab = tabOf(id);
  if (!page?.open || !tab?.url || pageStatus(id).phase === "failed") return;
  updateBrowser((state) => setBrowserPage(state, id, { title }));
  if (title && page.visited === pageKey(tab.url)) noteTitle(tab.url, title);
}

/** Catches what sends no event: in-page routing, and loads that fail. */
export async function syncPage(id: string) {
  const page = live.get(id);
  if (!page?.open || page.pending || pageStatus(id).phase === "failed") return;
  const turn = page.turn;
  const state = await api.browserState(id).catch(() => null);
  if (!state || live.get(id) !== page || page.turn !== turn || pageStatus(id).phase === "failed") return;
  if (state.failed) {
    patch(id, { phase: "failed", error: "The page couldn't be reached. Check the address and your connection." });
    return;
  }
  if (state.url) {
    updateBrowser((tabs) => setBrowserPage(tabs, id, state.title || !state.loading ? { url: state.url, title: state.title } : { url: state.url }));
  }
  patch(id, {
    phase: state.loading ? "loading" : "ready",
    progress: state.loading ? Math.max(0.1, Math.round(state.progress * 20) / 20) : 1,
    back: state.back,
    forward: state.forward,
  });
  if (!state.loading && state.url) visit(id, page);
}

function syncSoon(id: string) {
  setTimeout(() => void syncPage(id), 150);
}
