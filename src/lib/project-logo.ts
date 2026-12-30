/** A file the sidebar can paint in place of the project folder. */
export type ProjectLogoFile = { path: string; name?: string; modified?: number | null };

/** Folders inside one app that may hold its icon, in the order they win a tie. */
const LOGO_DIRS = [
  "",
  "public",
  "static",
  "app",
  "app/public",
  "src/app",
  "assets",
  "src/assets",
  "images",
  "img",
  "src",
  "brand",
  "branding",
  "public_html",
  "www",
  "wwwroot",
  "resources",
  "src-tauri/icons",
  "icons",
  "public/images",
  "public/img",
  "public/assets",
  "public/icons",
  "public/favicon",
  "public/brand",
  "static/images",
  "static/img",
  "assets/images",
  "assets/img",
  "assets/icons",
  "src/assets/images",
  "src/assets/img",
  "src/images",
  "src/static",
] as const;

/** Folders that hold several apps. */
const APP_PARENTS = new Set(["apps", "packages", "crates", "projects", "services"]);

/** Apps that most likely carry the project's icon come first. These also count directly in the project. */
const APP_NAMES = [
  "web",
  "website",
  "frontend",
  "client",
  "site",
  "landing",
  "marketing",
  "dashboard",
  "webapp",
  "ui",
  "desktop",
  "app",
  "brand",
  "mobile",
  "mac",
  "ios",
  "server",
  "backend",
];

const SKIPPED_APPS = new Set(["e2e", "test", "tests", "config", "eslint-config", "tsconfig", "node_modules"]);
const MAX_APPS = 8;

const DIR_RANK = new Map<string, number>(LOGO_DIRS.map((dir, index) => [dir, index]));
/** `src-tauri` holds nothing itself, but its `icons` folder does. */
const PASS_THROUGH = new Set(["src-tauri"]);

const FAVICON_FORMATS = ["ico", "png", "svg", "jpg", "jpeg", "webp", "gif", "avif"];
const LOGO_FORMATS = ["svg", "png", "jpg", "jpeg", "webp", "gif", "avif", "ico"];
const LOGO_NAMES = [
  "logo",
  "icon",
  "app-icon",
  "appicon",
  "app_icon",
  "apple-touch-icon",
  "apple-icon",
  "logomark",
  "logo-mark",
  "logo_mark",
  "logo-icon",
  "logo_icon",
  "logo192",
  "logo512",
  "icon-192",
  "icon-192x192",
  "icon192",
  "icon-512",
  "icon-512x512",
  "android-chrome-192x192",
  "android-chrome-512x512",
  "web-app-manifest-192x192",
  "pwa-192x192",
  "128x128",
];

type LogoEntry = { path: string; kind: string };

function slashPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function split(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return { dir: slash < 0 ? "" : path.slice(0, slash), name: path.slice(slash + 1) };
}

function knownDirs(entries: LogoEntry[], keep: (key: string) => boolean): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "dir") continue;
    const path = slashPath(entry.path);
    const key = path.toLowerCase();
    if (!key || seen.has(key) || !keep(key)) continue;
    seen.add(key);
    found.push(path);
  }
  return found;
}

const isLogoDir = (key: string) => key !== "" && (DIR_RANK.has(key) || PASS_THROUGH.has(key));

/**
 * Logo folders sitting directly in the project. The original path is kept so
 * the listing can open that folder on a case-sensitive disk.
 */
export function rootLogoDirs(entries: LogoEntry[]): string[] {
  return knownDirs(entries, (key) => !key.includes("/") && isLogoDir(key));
}

/** Deeper icon folders, such as `src/app`. Only known paths are walked. */
export function nestedLogoDirs(entries: LogoEntry[]): string[] {
  return knownDirs(entries, (key) => key.includes("/") && isLogoDir(key));
}

type Ranked = { favicon: boolean; rank: number };

function rankName(name: string, dir: string): Ranked | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const stem = name.slice(0, dot);
  const format = name.slice(dot + 1);
  if (stem === "favicon" || /^favicon[-_]\d/.test(stem)) {
    const rank = FAVICON_FORMATS.indexOf(format);
    if (rank < 0) return null;
    return { favicon: true, rank: stem === "favicon" ? rank : FAVICON_FORMATS.length + rank };
  }
  // The bare size is only an icon in Tauri's folder.
  if (stem === "128x128" && !dir.endsWith("icons")) return null;
  const kind = LOGO_NAMES.indexOf(stem);
  const rank = LOGO_FORMATS.indexOf(format);
  if (kind < 0 || rank < 0) return null;
  return { favicon: false, rank: kind * LOGO_FORMATS.length + rank };
}

type Best = Ranked & { path: string; depth: number; dirRank: number };

function better(next: Best, prev: Best): boolean {
  if (next.favicon !== prev.favicon) return next.favicon;
  if (next.depth !== prev.depth) return next.depth < prev.depth;
  if (next.rank !== prev.rank) return next.rank < prev.rank;
  return next.dirRank < prev.dirRank;
}

/**
 * The image to show for a project.
 * A favicon wins, including one under public, app, or src/app.
 * Other logo and icon images are used only when no favicon is there.
 * A shallower file wins. Anything outside those folders is ignored.
 */
export function pickProjectLogo(files: ProjectLogoFile[]): string | null {
  let best: Best | null = null;
  for (const file of files) {
    const path = slashPath(file.path);
    if (!path) continue;
    const dir = split(path).dir.toLowerCase();
    const dirRank = DIR_RANK.get(dir);
    if (dirRank === undefined) continue;
    const name = split(slashPath(file.name ?? path)).name.toLowerCase();
    const ranked = rankName(name, dir);
    if (!ranked) continue;
    const next: Best = { ...ranked, path, depth: path.split("/").length - 1, dirRank };
    if (!best || better(next, best)) best = next;
  }
  return best?.path ?? null;
}

type ListedFile = ProjectLogoFile & { kind: string };
type ListDir<T> = (dir: string) => Promise<T[]>;

/** `base` is an app inside the project. Paths come back relative to the project. */
async function searchApp<T extends ListedFile>(root: T[], base: string, list: ListDir<T>): Promise<T | null> {
  const prefix = base ? `${base}/` : "";
  const inside = (entry: T): T => ({ ...entry, path: slashPath(entry.path).slice(prefix.length) });
  const all = new Map<string, T>();
  const note = (rows: T[]) =>
    rows.map((row) => {
      const local = inside(row);
      all.set(local.path, row);
      return local;
    });
  let next = rootLogoDirs(note(root));
  while (next.length) {
    next = nestedLogoDirs(note((await Promise.all(next.map((dir) => list(prefix + dir)))).flat()));
  }
  const picked = pickProjectLogo([...all.values()].filter((row) => row.kind !== "dir").map(inside));
  return picked ? (all.get(picked) ?? null) : null;
}

function appRank(path: string): number {
  const index = APP_NAMES.indexOf(split(path).name.toLowerCase());
  return index < 0 ? APP_NAMES.length : index;
}

async function appDirs<T extends ListedFile>(root: T[], list: ListDir<T>): Promise<string[]> {
  const top = (entry: T) => (entry.kind === "dir" ? slashPath(entry.path).toLowerCase() : "");
  const direct = root.filter((entry) => APP_NAMES.includes(top(entry)) && !isLogoDir(top(entry)));
  const parents = root.filter((entry) => APP_PARENTS.has(top(entry)));
  const nested = (await Promise.all(parents.map((entry) => list(slashPath(entry.path))))).flat().filter((entry) => {
    const name = top(entry);
    return name && !split(name).name.startsWith(".") && !SKIPPED_APPS.has(split(name).name);
  });
  return [...direct, ...nested]
    .map((entry) => slashPath(entry.path))
    .sort((a, b) => appRank(a) - appRank(b) || a.localeCompare(b))
    .slice(0, MAX_APPS);
}

/** The icon of the project itself, in the folders directly around its root. */
export function findOwnLogo<T extends ListedFile>(root: T[], list: ListDir<T>): Promise<T | null> {
  return searchApp(root, "", list);
}

/** For a monorepo: a favicon from any app first, then a logo from the likeliest app. */
export async function findAppLogo<T extends ListedFile>(root: T[], list: ListDir<T>): Promise<T | null> {
  const apps = await appDirs(root, list);
  const found = await Promise.all(apps.map(async (app) => searchApp(await list(app), app, list)));
  const hits = found.flatMap((hit) => (hit ? [hit] : []));
  return hits.find((hit) => split(hit.path).name.toLowerCase().startsWith("favicon")) ?? hits[0] ?? null;
}
