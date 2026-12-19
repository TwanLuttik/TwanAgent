export type BrowserTab = {
  id: string;
  url: string;
  title: string;
};

export type BrowserState = {
  tabs: BrowserTab[];
  activeId: string | null;
  /** The center stage is showing the active page. Chat and files stay in the tab bar. */
  focused: boolean;
};

export type BrowserPagePatch = {
  url?: string;
  title?: string;
};

export function emptyBrowser(): BrowserState {
  return { tabs: [], activeId: null, focused: false };
}

const APP_DEV_PORT = "1430";

/**
 * http(s) only, and not the app itself. The dev server and `*.localhost`
 * protocols would let a page call app commands if a child webview loaded them.
 */
export function pageUrl(raw: string): string | null {
  const url = raw.trim();
  const rest = url.startsWith("https://")
    ? url.slice("https://".length)
    : url.startsWith("http://")
      ? url.slice("http://".length)
      : null;
  if (!rest) return null;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 32 || code === 127) return null;
  }
  if (appOrigin(url)) return null;
  return url;
}

function appOrigin(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith(".localhost")) return true;
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return loopback && port === APP_DEV_PORT;
}

export function openBrowserUrl(state: BrowserState, raw: string, id = newPageId()): BrowserState {
  const url = pageUrl(raw);
  if (!url) return state;
  const existing = state.tabs.find((tab) => tab.url === url);
  if (existing) {
    if (state.activeId === existing.id && state.focused) return state;
    return { ...state, activeId: existing.id, focused: true };
  }
  const tab: BrowserTab = { id, url, title: "" };
  return { tabs: [...state.tabs, tab], activeId: tab.id, focused: true };
}

export function closeBrowserTab(state: BrowserState, id: string): BrowserState {
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (tabs.length === 0) return emptyBrowser();
  if (state.activeId !== id) return { ...state, tabs };
  const neighbor = tabs[idx] ?? tabs[idx - 1];
  return { tabs, activeId: neighbor?.id ?? null, focused: true };
}

export function selectBrowserTab(state: BrowserState, id: string): BrowserState {
  if (!state.tabs.some((tab) => tab.id === id)) return state;
  if (state.activeId === id && state.focused) return state;
  return { ...state, activeId: id, focused: true };
}

export function blurBrowser(state: BrowserState): BrowserState {
  if (!state.focused) return state;
  return { ...state, focused: false };
}

export function setBrowserPage(state: BrowserState, id: string, patch: BrowserPagePatch): BrowserState {
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const current = state.tabs[idx];
  if (!current) return state;
  const url = patch.url === undefined ? current.url : (pageUrl(patch.url) ?? current.url);
  const title = patch.title === undefined ? current.title : patch.title.trim();
  if (url === current.url && title === current.title) return state;
  const tabs = state.tabs.slice();
  tabs[idx] = { ...current, url, title };
  return { ...state, tabs };
}

export function browserTabLabel(tab: BrowserTab): string {
  const title = tab.title.trim();
  if (title) return title;
  try {
    return new URL(tab.url).host || tab.url;
  } catch {
    return tab.url || "Page";
  }
}

export function activeBrowserTab(state: BrowserState): BrowserTab | null {
  if (!state.focused || !state.activeId) return null;
  return state.tabs.find((tab) => tab.id === state.activeId) ?? null;
}

function newPageId(): string {
  return crypto.randomUUID();
}
