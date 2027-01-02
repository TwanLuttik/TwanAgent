// Points the download buttons at the newest installer for each platform.
// The markup links to the releases page, which stays in place when this fails.

const REPO = "TwanLuttik/TwanAgent";
// Not /releases/latest: that endpoint skips prereleases.
const API = `https://api.github.com/repos/${REPO}/releases?per_page=10`;
const CACHE_KEY = "twanagent-downloads";
const CACHE_MS = 10 * 60 * 1000;

// Asset names carry the version, such as TwanAgent_1.0.0-beta.1_x64-setup.exe.
// Earlier patterns win inside one release. Server binaries never match.
const PATTERNS = {
  macos: [/^TwanAgent_[^/\\]+\.dmg$/, /^TwanAgent_[^/\\]+\.app\.tar\.gz$/],
  windows: [/^TwanAgent_[^/\\]+_x64-setup\.exe$/, /^TwanAgent_[^/\\]+-setup\.exe$/, /^TwanAgent_[^/\\]+\.msi$/],
};

function parseVersion(tag) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(tag ?? "").trim());
  if (!m) return null;
  return { core: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split(".") : [], text: m[0].replace(/^v/, "").split("+")[0] };
}

/** Semver order: 1.0.0 is newer than 1.0.0-beta.10, which is newer than 1.0.0-beta.9. */
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const l = x.pre[i], r = y.pre[i];
    if (l === r) continue;
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    const ln = /^\d+$/.test(l), rn = /^\d+$/.test(r);
    if (ln && rn) return +l - +r;
    if (ln !== rn) return ln ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

function safeUrl(raw) {
  try {
    const url = new URL(raw);
    const prefix = `/${REPO}/releases/download/`.toLowerCase();
    return url.protocol === "https:" && url.host === "github.com" && url.pathname.toLowerCase().startsWith(prefix);
  } catch {
    return false;
  }
}

function usable(asset) {
  return asset && typeof asset.name === "string" && (asset.state ?? "uploaded") === "uploaded" && asset.size !== 0 && safeUrl(asset.browser_download_url);
}

/**
 * The newest installer per platform. A fresh release can have only its macOS
 * asset for a while, so each platform looks further back on its own.
 */
export function pickDownloads(releases) {
  const found = {};
  if (!Array.isArray(releases)) return found;
  const rows = releases
    .filter((r) => r && !r.draft && Array.isArray(r.assets) && parseVersion(r.tag_name))
    .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
  for (const [platform, patterns] of Object.entries(PATTERNS)) {
    for (const row of rows) {
      const assets = row.assets.filter(usable);
      const asset = patterns.map((p) => assets.find((a) => p.test(a.name))).find(Boolean);
      if (!asset) continue;
      found[platform] = { url: asset.browser_download_url, version: parseVersion(row.tag_name).text, name: asset.name, size: Number(asset.size) || 0 };
      break;
    }
  }
  return found;
}

function readCache(storage, now) {
  try {
    const { at, found } = JSON.parse(storage.getItem(CACHE_KEY));
    if (!(now - at >= 0 && now - at < CACHE_MS)) return null;
    return Object.values(found).every((d) => safeUrl(d.url)) ? found : null;
  } catch {
    return null;
  }
}

/** Resolves to whatever was found. Never rejects. */
export async function loadDownloads({ fetcher = fetch, storage = null, now = Date.now(), timeout = 8000 } = {}) {
  const cached = storage && readCache(storage, now);
  if (cached) return cached;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    const res = await fetcher(API, { headers: { Accept: "application/vnd.github+json" }, signal: abort.signal });
    if (!res.ok) return {};
    const found = pickDownloads(await res.json());
    try {
      if (storage && Object.keys(found).length) storage.setItem(CACHE_KEY, JSON.stringify({ at: now, found }));
    } catch { /* Private browsing can refuse storage. */ }
    return found;
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

const NAMES = { macos: "macOS", windows: "Windows" };

export function versionLine(found) {
  const { macos, windows } = found;
  if (macos && windows && macos.version === windows.version) return `Version ${macos.version}.`;
  const parts = Object.keys(NAMES).filter((k) => found[k]).map((k) => `${NAMES[k]} ${found[k].version}`);
  return parts.length ? `${parts.join(", ")}.` : "";
}

export function mountDownloads(doc = document) {
  const links = [...doc.querySelectorAll("[data-download]")];
  if (!links.length) return;

  // Put the visitor's own platform first.
  const ua = navigator.userAgentData?.platform || navigator.userAgent;
  if (/win/i.test(ua)) {
    const win = links.find((l) => l.dataset.download === "windows"), mac = links.find((l) => l.dataset.download === "macos");
    if (win && mac) {
      mac.before(win);
      win.classList.remove("ghost");
      mac.classList.add("ghost");
    }
  }

  let storage = null;
  try { storage = localStorage; } catch { /* Blocked storage. */ }
  let pending = true;
  const done = loadDownloads({ storage }).then((found) => {
    pending = false;
    for (const link of links) {
      const d = found[link.dataset.download];
      if (!d) continue;
      link.href = d.url;
      link.title = d.size ? `${d.name} (${Math.round(d.size / 1e6)} MB)` : d.name;
    }
    const line = doc.querySelector("[data-version]");
    const text = versionLine(found);
    if (line && text) line.textContent = text;
  });

  // A click that beats the lookup waits a moment for it.
  for (const link of links) {
    link.addEventListener("click", (e) => {
      if (!pending || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      link.setAttribute("aria-busy", "true");
      Promise.race([done, new Promise((r) => setTimeout(r, 2500))]).then(() => {
        link.removeAttribute("aria-busy");
        location.assign(link.href);
      });
    });
  }
}
