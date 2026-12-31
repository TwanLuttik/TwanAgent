/** One screen floats over the chat at a time. A pull request is a tab, and usage and servers are in Settings. */
export type AppOverlay =
  | { kind: "none" }
  | { kind: "settings" }
  | { kind: "docs" }
  | { kind: "project"; path: string; name: string };

export type OverlayScreen = "settings" | "docs";

const NONE: AppOverlay = { kind: "none" };

export function overlayNone(): AppOverlay {
  return NONE;
}

/** Flags the existing views already read. They cannot be true together. */
export function overlayFlags(overlay: AppOverlay): {
  showSettings: boolean;
  showDocs: boolean;
  projectSettings: { path: string; name: string } | null;
} {
  return {
    showSettings: overlay.kind === "settings",
    showDocs: overlay.kind === "docs",
    projectSettings: overlay.kind === "project" ? { path: overlay.path, name: overlay.name } : null,
  };
}

/** `go` is where the user wanted to be, when that is another page of the same screen. */
type Refused = (go?: () => void) => void;

let held: { refused: Refused } | null = null;

/**
 * Keeps the open screen up while it has unsaved work. `refused` hears about
 * shortcuts that tried to leave. Returns the release.
 */
export function holdOverlay(refused: Refused): () => void {
  const mine = { refused };
  held = mine;
  return () => {
    if (held === mine) held = null;
  };
}

/** True when the open screen has unsaved work. It then asks the user what to do. */
export function refuseLeavingOverlay(go?: () => void): boolean {
  if (!held) return false;
  held.refused(go);
  return true;
}

/** Ways out that the open page wants to answer itself. */
export type LeaveBy = "close" | "backdrop";
export type LeaveGuard = { dismiss: (by: LeaveBy) => void; keepsFocus: () => boolean };

let guard: LeaveGuard | null = null;

/** Hands closing the screen to the page inside it. Returns the release. */
export function guardLeaving(next: LeaveGuard): () => void {
  guard = next;
  return () => {
    if (guard === next) guard = null;
  };
}

export function leaveGuard(): LeaveGuard | null {
  return guard;
}

/** True while the open screen has unsaved work, so nothing else may replace or close it. */
export function overlayHeld(): boolean {
  return held != null;
}

export function showOverlay(current: AppOverlay, kind: OverlayScreen): AppOverlay {
  if (current.kind === kind) return current;
  return { kind };
}

export function openProjectOverlay(current: AppOverlay, path: string, name: string): AppOverlay {
  if (current.kind === "project" && current.path === path && current.name === name) return current;
  return { kind: "project", path, name };
}

export function closeOverlay(current: AppOverlay, kind: AppOverlay["kind"]): AppOverlay {
  if (current.kind !== kind) return current;
  return NONE;
}

export function closeEveryOverlay(current: AppOverlay): AppOverlay {
  if (current.kind === "none") return current;
  return NONE;
}

export function dismissProjectOverlay(
  current: AppOverlay,
  path: string,
  same: (left: string, right: string) => boolean,
): AppOverlay {
  if (current.kind !== "project" || !same(current.path, path)) return current;
  return NONE;
}
