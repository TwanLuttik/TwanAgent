export type BrowserTab = {
  id: string;
  /** Empty on a new tab that still shows the start page. */
  url: string;
  title: string;
  /** Opened from the start page, so Back can return there. */
  fromStart?: boolean;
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
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.endsWith(".localhost")) return true;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return isLoopbackHost(host) && port === APP_DEV_PORT;
}

export function isLoopbackHost(raw: string): boolean {
  const host = raw.toLowerCase().replace(/\.+$/, "");
  return (
    host === "localhost" ||
    /^127(\.\d{1,3}){3}$/.test(host) ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "[::]" ||
    /^\[::ffff:7f[0-9a-f]{2}:/.test(host)
  );
}

/** This computer or something on the local network. */
export function isLocalHost(raw: string): boolean {
  const host = raw.toLowerCase().replace(/\.+$/, "");
  if (isLoopbackHost(host)) return true;
  if (/\.(local|test|internal|lan|home\.arpa)$/.test(host)) return true;
  return /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(host);
}

function parsed(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function isLocalUrl(url: string): boolean {
  const page = parsed(url);
  return page ? isLocalHost(page.hostname) : false;
}

/** `example.com`, without `www.`. */
export function siteName(url: string): string {
  return (parsed(url)?.host ?? url).replace(/^www\./, "");
}

/** The address without its scheme or a lone trailing slash. */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/^([^/?#]+)\/$/, "$1");
}

/** One spelling per page, so `example.com` and `example.com/` match. */
export function pageKey(url: string): string {
  return parsed(url)?.href ?? url;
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

/** Always a new tab. An empty address shows the start page. */
export function newBrowserTab(state: BrowserState, raw = "", id = newPageId(), after?: string): BrowserState {
  const url = raw ? pageUrl(raw) : "";
  if (url === null) return state;
  const tab: BrowserTab = { id, url, title: "" };
  const at = after ? state.tabs.findIndex((row) => row.id === after) : -1;
  const tabs = state.tabs.slice();
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab);
  return { tabs, activeId: id, focused: true };
}

/** Brings back the page that was open last, or starts one. */
export function showBrowser(state: BrowserState, home = "", id = newPageId()): BrowserState {
  const tab = state.tabs.find((row) => row.id === state.activeId) ?? state.tabs[state.tabs.length - 1];
  if (tab) return selectBrowserTab(state, tab.id);
  return newBrowserTab(state, pageUrl(home) ?? "", id);
}

/** Leaves the start page for an address. */
export function leaveStartPage(state: BrowserState, id: string, raw: string): BrowserState {
  const url = pageUrl(raw);
  if (!url || !state.tabs.some((tab) => tab.id === id)) return state;
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? { id, url, title: "", fromStart: true } : tab)) };
}

export function returnToStartPage(state: BrowserState, id: string): BrowserState {
  if (!state.tabs.some((tab) => tab.id === id)) return state;
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === id ? { id, url: "", title: "" } : tab)) };
}

export function closeOtherBrowserTabs(state: BrowserState, id: string): BrowserState {
  const tab = state.tabs.find((row) => row.id === id);
  if (!tab || state.tabs.length === 1) return state;
  return { ...state, tabs: [tab], activeId: id };
}

export function closeBrowserTab(state: BrowserState, id: string): BrowserState {
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (tabs.length === 0) return emptyBrowser();
  if (state.activeId !== id) return { ...state, tabs };
  const neighbor = tabs[idx] ?? tabs[idx - 1];
  return { tabs, activeId: neighbor?.id ?? null, focused: state.focused };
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
  // A late event from the page that was left must not fill the start page.
  if (!current || !current.url) return state;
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
  if (!tab.url) return "New tab";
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

/** Open pages as saved between launches. */
export function saveBrowserTabs(state: BrowserState): string {
  return JSON.stringify(state.tabs.filter((tab) => tab.url).map(({ url, title }) => ({ url, title })));
}

/** Saved pages come back as tabs. None loads until it is opened. */
export function restoreBrowserTabs(raw: string | null | undefined, makeId = newPageId): BrowserState {
  let rows: unknown;
  try {
    rows = raw ? JSON.parse(raw) : [];
  } catch {
    return emptyBrowser();
  }
  if (!Array.isArray(rows)) return emptyBrowser();
  const tabs: BrowserTab[] = [];
  for (const row of rows.slice(0, 30)) {
    const url = typeof row?.url === "string" ? pageUrl(row.url) : null;
    if (url) tabs.push({ id: makeId(), url, title: typeof row.title === "string" ? row.title : "" });
  }
  return tabs.length ? { tabs, activeId: tabs[tabs.length - 1]!.id, focused: false } : emptyBrowser();
}

export function newPageId(): string {
  return crypto.randomUUID();
}
