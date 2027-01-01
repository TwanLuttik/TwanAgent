/** Browser settings, what the address bar understands, and saved pages. */
import { isLocalHost, isLocalUrl, pageKey, pageUrl, shortUrl } from "./browser.ts";

export type LinkTarget = "app" | "system";
export type BrowserLayout = "full" | "side";
export type LauncherPlace = "new" | "always" | "off";
export type PopupMode = "tab" | "same" | "system" | "block";

export type BrowserPrefs = {
  links: LinkTarget;
  /** Local addresses open in the app even when other links go to the system browser. */
  localInApp: boolean;
  /** GitHub pull requests open in the app's own view. */
  pullsInApp: boolean;
  layout: BrowserLayout;
  /** Share of the width the browser takes beside the chat. */
  sideShare: number;
  launcher: LauncherPlace;
  /** Empty shows the start page. */
  home: string;
  engine: string;
  /** Address with `%s` where the search goes. */
  customEngine: string;
  zoom: number;
  restoreTabs: boolean;
  showServers: boolean;
  popups: PopupMode;
  downloads: boolean;
  swipe: boolean;
  history: boolean;
  privateMode: boolean;
};

export const DEFAULT_BROWSER_PREFS: BrowserPrefs = {
  links: "app",
  localInApp: true,
  pullsInApp: true,
  layout: "full",
  sideShare: 0.5,
  launcher: "new",
  home: "",
  engine: "google",
  customEngine: "",
  zoom: 1,
  restoreTabs: false,
  showServers: true,
  popups: "tab",
  downloads: true,
  swipe: true,
  history: true,
  privateMode: false,
};

export const BROWSER_PREFS_KEY = "twanagent.browser";
export const BROWSER_HISTORY_KEY = "twanagent.browser.history";
export const BROWSER_BOOKMARKS_KEY = "twanagent.browser.bookmarks";
export const BROWSER_TABS_KEY = "twanagent.browser.tabs";

export const SEARCH_ENGINES = [
  { id: "google", label: "Google", url: "https://www.google.com/search?q=%s" },
  { id: "duckduckgo", label: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  { id: "bing", label: "Bing", url: "https://www.bing.com/search?q=%s" },
  { id: "brave", label: "Brave Search", url: "https://search.brave.com/search?q=%s" },
  { id: "kagi", label: "Kagi", url: "https://kagi.com/search?q=%s" },
  { id: "perplexity", label: "Perplexity", url: "https://www.perplexity.ai/search?q=%s" },
  { id: "startpage", label: "Startpage", url: "https://www.startpage.com/do/search?q=%s" },
  { id: "ecosia", label: "Ecosia", url: "https://www.ecosia.org/search?q=%s" },
] as const;

export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

export function stepZoom(zoom: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((step) => step > zoom + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  return [...ZOOM_STEPS].reverse().find((step) => step < zoom - 0.001) ?? ZOOM_STEPS[0]!;
}

export const zoomLabel = (zoom: number) => `${Math.round(zoom * 100)}%`;

export const clampSideShare = (share: number) => (Number.isFinite(share) ? Math.min(0.75, Math.max(0.25, share)) : 0.5);

function readJson(raw: string | null | undefined): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const oneOf = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
  options.includes(value as T) ? (value as T) : fallback;

export function validEngine(template: string): boolean {
  return template.includes("%s") && pageUrl(template.replace("%s", "q")) !== null;
}

export function parseBrowserPrefs(raw: string | null | undefined): BrowserPrefs {
  const value = readJson(raw);
  const saved = (value && typeof value === "object" ? value : {}) as Partial<Record<keyof BrowserPrefs, unknown>>;
  const prefs = { ...DEFAULT_BROWSER_PREFS };
  for (const key of Object.keys(prefs) as (keyof BrowserPrefs)[]) {
    if (typeof prefs[key] === "boolean" && typeof saved[key] === "boolean") {
      (prefs as Record<string, unknown>)[key] = saved[key];
    }
  }
  prefs.links = oneOf(saved.links, ["app", "system"], prefs.links);
  prefs.layout = oneOf(saved.layout, ["full", "side"], prefs.layout);
  prefs.launcher = oneOf(saved.launcher, ["new", "always", "off"], prefs.launcher);
  prefs.popups = oneOf(saved.popups, ["tab", "same", "system", "block"], prefs.popups);
  prefs.engine = oneOf(saved.engine, [...SEARCH_ENGINES.map((row) => row.id as string), "custom"], prefs.engine);
  if (typeof saved.customEngine === "string" && validEngine(saved.customEngine)) prefs.customEngine = saved.customEngine;
  if (typeof saved.home === "string") prefs.home = pageUrl(saved.home) ?? "";
  if (typeof saved.zoom === "number" && ZOOM_STEPS.includes(saved.zoom)) prefs.zoom = saved.zoom;
  if (typeof saved.sideShare === "number") prefs.sideShare = clampSideShare(saved.sideShare);
  return prefs;
}

export function searchEngine(prefs: Pick<BrowserPrefs, "engine" | "customEngine">): { label: string; url: string } {
  if (prefs.engine === "custom" && validEngine(prefs.customEngine)) {
    return { label: new URL(prefs.customEngine.replace("%s", "q")).hostname.replace(/^www\./, ""), url: prefs.customEngine };
  }
  return SEARCH_ENGINES.find((row) => row.id === prefs.engine) ?? SEARCH_ENGINES[0];
}

export function searchUrl(query: string, prefs: Pick<BrowserPrefs, "engine" | "customEngine">): string {
  return searchEngine(prefs).url.replace("%s", () => encodeURIComponent(query.trim()));
}

/** Where a clicked link goes. `flip` is a ⌘-click, which picks the other one. */
export function linkTarget(url: string, prefs: BrowserPrefs, flip = false): LinkTarget {
  const target: LinkTarget = prefs.localInApp && isLocalUrl(url) ? "app" : prefs.links;
  if (!flip) return target;
  return target === "app" ? "system" : "app";
}

export function launcherShown(place: LauncherPlace, newChat: boolean): boolean {
  return place === "always" || (place === "new" && newChat);
}

/** File endings that read as a search when typed alone, such as `main.rs`. */
const FILE_ENDINGS = new Set(["rs", "ts", "js", "py", "md", "sh", "go", "rb", "cs", "kt", "pl", "cc", "hh", "txt", "json", "toml", "yaml", "yml", "tsx", "jsx", "css", "html", "lock", "log", "exe", "env", "sql", "swift", "java", "cpp", "hpp", "vue", "php", "xml", "csv", "png", "jpg", "gif", "svg", "pdf", "zip"]);

const validPort = (port: string) => Number(port) >= 1 && Number(port) <= 65535;

/** The address typed text names, or null when it reads as a search. */
export function typedAddress(raw: string): string | null {
  const text = raw.trim();
  if (!text || /\s/.test(text)) return null;
  const scheme = /^(https?):\/\//i.exec(text);
  if (scheme) return scheme[1]!.toLowerCase() + text.slice(scheme[1]!.length);
  const port = /^:?(\d{2,5})([/?#].*)?$/.exec(text);
  if (port) {
    // A bare number is a port only where dev servers usually listen. `2024` is a search.
    const n = Number(port[1]);
    const likely = text.startsWith(":") || (n >= 3000 && n <= 9999);
    return likely && validPort(port[1]!) ? `http://localhost:${port[1]}${port[2] ?? ""}` : null;
  }
  const match = /^(\[[0-9a-f:]+\]|[^/?#:@[\]]+)(?::(\d{1,5}))?([/?#].*)?$/i.exec(text);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const given = match[2];
  const rest = match[3] ?? "";
  if (given && !validPort(given)) return null;
  if (host.startsWith("[")) return `${isLocalHost(host) ? "http" : "https"}://${text}`;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((part) => Number(part) <= 255) ? `http://${text}` : null;
  }
  if (!/^[\p{L}\p{N}_-]+(\.[\p{L}\p{N}_-]+)*$/u.test(host)) return null;
  if (isLocalHost(host)) return `http://${text}`;
  const labels = host.split(".");
  if (labels.length === 1) return given ? `http://${text}` : null;
  const ending = labels[labels.length - 1]!;
  if (!/^(\p{L}{2,}|xn--[a-z0-9-]+)$/u.test(ending)) return null;
  if (!given && !rest && labels.length === 2 && FILE_ENDINGS.has(ending)) return null;
  return `https://${text}`;
}

export type Resolved = { kind: "page" | "search"; url: string } | { kind: "blocked"; reason: string };

/** What pressing Enter in the address bar does. */
export function resolveAddress(raw: string, prefs: Pick<BrowserPrefs, "engine" | "customEngine">): Resolved | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^(file|javascript|data|about|chrome|tauri|asset|view-source|blob):/i.test(text)) {
    return { kind: "blocked", reason: "Only http and https addresses open here." };
  }
  const address = typedAddress(text);
  if (address === null) return { kind: "search", url: searchUrl(text, prefs) };
  const url = pageUrl(address);
  return url ? { kind: "page", url } : { kind: "blocked", reason: "That address can't be opened here." };
}

export type SavedPage = { url: string; title: string; at: number; visits: number };

export const HISTORY_LIMIT = 500;

export function parseSavedPages(raw: string | null | undefined): SavedPage[] {
  const rows = readJson(raw);
  if (!Array.isArray(rows)) return [];
  const pages: SavedPage[] = [];
  for (const row of rows) {
    const url = typeof row?.url === "string" ? pageUrl(row.url) : null;
    if (!url) continue;
    pages.push({
      url,
      title: typeof row.title === "string" ? row.title : "",
      at: typeof row.at === "number" ? row.at : 0,
      visits: typeof row.visits === "number" && row.visits > 0 ? row.visits : 1,
    });
  }
  return pages;
}

/** Sign-in callbacks carry secrets in the address. Those are not kept. */
export function worthKeeping(url: string): boolean {
  if (url.length > 2000) return false;
  try {
    const page = new URL(url);
    if (page.username || page.password) return false;
    const secret = /^(access_token|id_token|refresh_token|token|api_key|apikey|password|secret|client_secret|auth|session|sig|signature|x-amz-signature)$/i;
    const keys = [...page.searchParams.keys(), ...new URLSearchParams(page.hash.slice(1)).keys()];
    if (keys.some((key) => secret.test(key))) return false;
    return !(page.searchParams.has("code") && page.searchParams.has("state"));
  } catch {
    return false;
  }
}

const same = (a: string, b: string) => a === b || pageKey(a) === pageKey(b);

export function findSaved(pages: SavedPage[], url: string): SavedPage | undefined {
  if (!url) return undefined;
  const key = pageKey(url);
  return pages.find((page) => page.url === url || pageKey(page.url) === key);
}

export function recordVisit(pages: SavedPage[], url: string, title: string, now: number): SavedPage[] {
  if (!pageUrl(url) || !worthKeeping(url)) return pages;
  const known = findSaved(pages, url);
  const page = { url, title: title.trim() || known?.title || "", at: now, visits: (known?.visits ?? 0) + 1 };
  return [page, ...pages.filter((row) => row !== known)].slice(0, HISTORY_LIMIT);
}

export function retitleSaved(pages: SavedPage[], url: string, title: string): SavedPage[] {
  const known = findSaved(pages, url);
  const next = title.trim();
  if (!known || !next || known.title === next) return pages;
  return pages.map((row) => (row === known ? { ...row, title: next } : row));
}

export function toggleBookmark(pages: SavedPage[], url: string, title: string, now: number): SavedPage[] {
  if (!pageUrl(url)) return pages;
  const known = findSaved(pages, url);
  return known ? pages.filter((row) => row !== known) : [...pages, { url, title: title.trim(), at: now, visits: 1 }];
}

export function forgetSaved(pages: SavedPage[], url: string): SavedPage[] {
  return pages.filter((row) => !same(row.url, url));
}

export function filterSaved(pages: SavedPage[], query: string): SavedPage[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return pages;
  return pages.filter((page) => {
    const text = `${page.title} ${shortUrl(page.url)}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export type Suggestion = { kind: "page" | "search" | "bookmark" | "history" | "server"; url: string; title: string };

/** Rows under the address bar. The first is what Enter does. */
export function suggest(
  raw: string,
  prefs: Pick<BrowserPrefs, "engine" | "customEngine">,
  sources: { bookmarks: SavedPage[]; history: SavedPage[]; servers?: { url: string; title: string }[] },
  limit = 7,
): Suggestion[] {
  const text = raw.trim();
  const first = resolveAddress(text, prefs);
  if (!first) return [];
  const rows: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (row: Suggestion) => {
    const key = pageKey(row.url);
    if (seen.has(key) || rows.length >= limit) return;
    seen.add(key);
    rows.push(row);
  };
  if (first.kind !== "blocked") add({ kind: first.kind, url: first.url, title: text });
  const needle = shortUrl(text).toLowerCase();
  const rank = (page: SavedPage) => (shortUrl(page.url).toLowerCase().startsWith(needle) ? 1000 : 0) + Math.min(page.visits, 100);
  const best = (pages: SavedPage[]) => filterSaved(pages, needle).sort((a, b) => rank(b) - rank(a));
  for (const page of best(sources.bookmarks)) add({ kind: "bookmark", url: page.url, title: page.title });
  for (const server of sources.servers ?? []) {
    if (`${server.title} ${shortUrl(server.url)}`.toLowerCase().includes(needle)) add({ kind: "server", ...server });
  }
  for (const page of best(sources.history)) add({ kind: "history", url: page.url, title: page.title });
  return rows;
}

/** A link, with any selected text quoted above it, for the composer. */
export function pageForChat(url: string, title: string, selection = ""): string {
  const label = title.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  const link = label ? `[${label}](${url})` : url;
  const quote = selection.trim();
  if (!quote) return link;
  return `${quote.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")}\n\n${link}`;
}
