import { captainAvatarColor, type CaptainAvatarType } from "./captain-avatar.ts";
import { shareRows } from "./captain-share.ts";

export type { CaptainAvatarType };

/** Where older captains without a project are stored. Not a folder on disk. New captains need a project. */
export const GLOBAL_CAPTAIN_HOME = "twanagent://captains";

const KEY = "twanagent.captainProfiles";
export const CAPTAIN_PROFILES_EVENT = "twanagent-captain-profiles";

const AVATARS = new Set<CaptainAvatarType>(["wave", "rings", "crest", "spark"]);

export type CaptainProfile = {
  id: string;
  name: string;
  /** Empty only for an older captain that still has to be given a project. */
  project: string;
  avatar: CaptainAvatarType;
  /** Palette id. Missing on older captains, which stay blue. */
  color: string;
  seed: number;
};

export type CaptainIcon = {
  id: string;
  name: string;
  path: string;
  avatar: CaptainAvatarType;
  color: string;
  seed: number;
};

export function isGlobalCaptainHome(path: string): boolean {
  return path.trim() === GLOBAL_CAPTAIN_HOME;
}

export function captainHome(project: string): string {
  const path = project.trim();
  return path || GLOBAL_CAPTAIN_HOME;
}

const EMPTY: CaptainProfile[] = [];
/** Same array until the saved list changes. A fresh array each read loops React. */
let cachedRaw: string | null = null;
let cached: CaptainProfile[] = EMPTY;

function storedProfiles(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function profilesFrom(raw: string): CaptainProfile[] {
  if (!raw) return EMPTY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY;
  }
  if (!Array.isArray(parsed)) return EMPTY;
  const profiles: CaptainProfile[] = [];
  for (const row of parsed) {
    const profile = readProfile(row);
    if (profile) profiles.push(profile);
  }
  return profiles.length ? profiles : EMPTY;
}

/** Cache of the profiles stored by the app. Null until that store is connected. */
let connected: CaptainProfile[] | null = null;

/** Serve this list from now on. Identical lists keep the same array. */
export function mirrorCaptainProfiles(next: CaptainProfile[]): void {
  if (connected && JSON.stringify(connected) === JSON.stringify(next)) return;
  connected = next.length ? shareRows(connected ?? undefined, next, (row) => row.id) : EMPTY;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CAPTAIN_PROFILES_EVENT));
}

/** Profiles an older version left in this browser profile. */
export function legacyCaptainProfiles(): CaptainProfile[] {
  return profilesFrom(storedProfiles());
}

export function dropLegacyCaptainProfiles(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Importing twice is harmless.
  }
}

export function profileFromStored(row: {
  id: string;
  name: string;
  home: string;
  avatar: string;
  color: string;
  seed: number;
}): CaptainProfile | null {
  return readProfile({
    ...row,
    avatar: AVATARS.has(row.avatar as CaptainAvatarType) ? row.avatar : "wave",
    project: isGlobalCaptainHome(row.home ?? "") ? "" : row.home,
  });
}

export function loadCaptainProfiles(): CaptainProfile[] {
  if (connected) return connected;
  const raw = storedProfiles();
  if (raw === cachedRaw) return cached;
  cachedRaw = raw;
  cached = profilesFrom(raw);
  return cached;
}

export function saveCaptainProfile(profile: CaptainProfile): CaptainProfile[] {
  const next = [profile, ...loadCaptainProfiles().filter((row) => row.id !== profile.id)];
  return storeProfiles(next);
}

/** Drop one saved captain. The conversation is removed separately. */
export function removeCaptainProfile(id: string): CaptainProfile[] {
  const key = id.trim();
  const current = loadCaptainProfiles();
  if (!key || !current.some((row) => row.id === key)) return current;
  return storeProfiles(current.filter((row) => row.id !== key));
}

function storeProfiles(next: CaptainProfile[]): CaptainProfile[] {
  if (connected) {
    mirrorCaptainProfiles(next);
    return connected;
  }
  const raw = JSON.stringify(next);
  try {
    localStorage.setItem(KEY, raw);
  } catch {
    // The icon row still updates for this session.
  }
  cached = next.length ? next : EMPTY;
  cachedRaw = storedProfiles();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CAPTAIN_PROFILES_EVENT));
  return cached;
}

export function subscribeCaptainProfiles(onChange: () => void): () => void {
  const notify = () => onChange();
  window.addEventListener(CAPTAIN_PROFILES_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(CAPTAIN_PROFILES_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
}

/** Saved captains first, then any captain chat that has no profile yet. */
export function captainIcons(
  threads: readonly { id: string; title?: string; path: string }[],
  profiles: readonly CaptainProfile[],
): CaptainIcon[] {
  const seen = new Set<string>();
  const icons: CaptainIcon[] = [];
  for (const profile of profiles) {
    if (!profile.id || seen.has(profile.id)) continue;
    seen.add(profile.id);
    icons.push({
      id: profile.id,
      name: profile.name.trim() || "Captain",
      path: captainHome(profile.project),
      avatar: profile.avatar,
      color: profile.color,
      seed: profile.seed,
    });
  }
  for (const thread of threads) {
    if (!thread.id || seen.has(thread.id)) continue;
    seen.add(thread.id);
    icons.push({
      id: thread.id,
      name: (thread.title || "").trim() || "Captain",
      path: thread.path,
      avatar: "wave",
      color: "blue",
      seed: 0,
    });
  }
  return icons;
}

function readProfile(value: unknown): CaptainProfile | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id.trim() : "";
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const avatar = row.avatar;
  const seed = typeof row.seed === "number" ? Math.trunc(row.seed) : 0;
  if (!id || !name || typeof avatar !== "string" || !AVATARS.has(avatar as CaptainAvatarType)) return null;
  return {
    id,
    name,
    project: typeof row.project === "string" ? row.project.trim() : "",
    avatar: avatar as CaptainAvatarType,
    color: captainAvatarColor(typeof row.color === "string" ? row.color : "").id,
    seed: Number.isFinite(seed) ? seed : 0,
  };
}
