import { convertFileSrc } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { fileStructureSignature, subscribeFileStructure } from "../lib/file-structure";
import { nestedLogoDirs, pickProjectLogo, rootLogoDirs } from "../lib/project-logo";
import * as api from "../lib/tauri";
import { Symbol } from "./Symbol";

const LOGO_POLL_MS = 8000;

const pollListeners = new Set<() => void>();
let pollTimer = 0;
let pollVisibility: (() => void) | null = null;

function bumpLogoPoll() {
  pollListeners.forEach((listener) => listener());
}

/** Re-read icons while the window is open. Finder edits do not bump the file refresh. */
function subscribeLogoPoll(listener: () => void): () => void {
  pollListeners.add(listener);
  if (pollListeners.size === 1) {
    pollTimer = window.setInterval(() => {
      if (document.hidden) return;
      bumpLogoPoll();
    }, LOGO_POLL_MS);
    pollVisibility = () => {
      if (!document.hidden) bumpLogoPoll();
    };
    document.addEventListener("visibilitychange", pollVisibility);
  }
  return () => {
    pollListeners.delete(listener);
    if (pollListeners.size === 0) {
      window.clearInterval(pollTimer);
      pollTimer = 0;
      if (pollVisibility) document.removeEventListener("visibilitychange", pollVisibility);
      pollVisibility = null;
    }
  };
}

function subscribeNothing(): () => void {
  return () => {};
}

const noLogo = () => null;

function readLogoDir(root: string, dir: string): Promise<api.Entry[]> {
  return api.listDir(root, dir).catch(() => []);
}

function logoUrl(abs: string, modified: number | null | undefined): string {
  const url = convertFileSrc(abs);
  if (modified == null) return url;
  return `${url}${url.includes("?") ? "&" : "?"}t=${modified}`;
}

async function findLogo(path: string): Promise<string | null> {
  const rootEntries = await api.listDir(path, "");
  const nested = (await Promise.all(rootLogoDirs(rootEntries).map((dir) => readLogoDir(path, dir)))).flat();
  const deepDirs = nestedLogoDirs(nested);
  const deep = deepDirs.length ? (await Promise.all(deepDirs.map((dir) => readLogoDir(path, dir)))).flat() : [];
  const files = [...rootEntries, ...nested, ...deep].filter((entry) => entry.kind !== "dir");
  const picked = pickProjectLogo(files);
  if (!picked) return null;
  const modified = files.find((entry) => entry.path.replace(/\\/g, "/") === picked)?.modified ?? null;
  const abs = await api.resolveFile(path, picked);
  return abs ? logoUrl(abs, modified) : null;
}

/**
 * One lookup per project. Every sidebar row shows its project's logo, and each
 * used to list the same folders again on every poll.
 */
type SharedLogo = {
  url: string | null;
  listeners: Set<() => void>;
  stop: () => void;
  refresh: number;
  reload: () => void;
};
const logos = new Map<string, SharedLogo>();

function sharedLogo(path: string): SharedLogo {
  const known = logos.get(path);
  if (known) return known;
  const logo: SharedLogo = { url: null, listeners: new Set(), stop: () => {}, refresh: 0, reload: () => {} };
  let generation = 0;
  logo.reload = () => {
    const mine = ++generation;
    findLogo(path).then(
      (url) => {
        if (mine !== generation || url === logo.url) return;
        logo.url = url;
        logo.listeners.forEach((listener) => listener());
      },
      // A failed poll keeps the icon already on screen.
      () => undefined,
    );
  };
  logos.set(path, logo);
  return logo;
}

function watchLogo(path: string, listener: () => void): () => void {
  const logo = sharedLogo(path);
  logo.listeners.add(listener);
  if (logo.listeners.size === 1) {
    let tree = fileStructureSignature(path);
    const stopTree = subscribeFileStructure(() => {
      const next = fileStructureSignature(path);
      if (next === tree) return;
      tree = next;
      logo.reload();
    });
    const stopPoll = subscribeLogoPoll(logo.reload);
    logo.stop = () => {
      stopTree();
      stopPoll();
    };
    logo.reload();
  }
  return () => {
    logo.listeners.delete(listener);
    if (!logo.listeners.size) logo.stop();
  };
}

/**
 * Favicon or logo for one project. Empty when none of the known folders has
 * one, so the folder glyph stays. A cloud project keeps the folder: its files
 * are not here.
 */
export function useProjectLogo(path: string, remote = false, refresh = 0): string | null {
  const watch = Boolean(path) && !remote;
  const subscribe = useCallback(
    (listener: () => void) => (watch ? watchLogo(path, listener) : subscribeNothing()),
    [watch, path],
  );
  useEffect(() => {
    if (!watch || !refresh) return;
    const logo = sharedLogo(path);
    if (logo.refresh === refresh) return;
    logo.refresh = refresh;
    logo.reload();
  }, [watch, path, refresh]);
  return useSyncExternalStore(subscribe, () => (watch ? (logos.get(path)?.url ?? null) : null), noLogo);
}

export function ProjectMark({
  path,
  remote = false,
  refresh = 0,
  active = false,
  cover = false,
  className = "size-3.5",
}: {
  path: string;
  remote?: boolean;
  refresh?: number;
  active?: boolean;
  /** Fill a parent frame. The parent clips the corners. */
  cover?: boolean;
  className?: string;
}) {
  const logo = useProjectLogo(path, remote, refresh);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [logo, refresh]);
  if (!logo || failed) {
    return (
      <Symbol
        name="folder.fill"
        className={`shrink-0 ${cover ? "size-4" : className} ${active ? "text-accent" : "text-muted"}`}
      />
    );
  }
  return (
    <img
      src={logo}
      alt=""
      draggable={false}
      onError={() => setFailed(true)}
      className={
        cover
          ? "size-full shrink-0 object-cover"
          : `${className} shrink-0 rounded-[3px] object-contain`
      }
    />
  );
}
