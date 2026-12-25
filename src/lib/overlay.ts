/** One screen covers the chat. Settings fills the canvas and keeps the tab bar. Docs and project settings float. A pull request is a tab, not a screen. */
export type AppOverlay =
  | { kind: "none" }
  | { kind: "settings" }
  | { kind: "servers" }
  | { kind: "usage" }
  | { kind: "docs" }
  | { kind: "project"; path: string; name: string };

export type OverlayScreen = "settings" | "servers" | "usage" | "docs";

const NONE: AppOverlay = { kind: "none" };

export function overlayNone(): AppOverlay {
  return NONE;
}

/** Flags the existing views already read. They cannot be true together. */
export function overlayFlags(overlay: AppOverlay): {
  showSettings: boolean;
  showServers: boolean;
  showUsage: boolean;
  showDocs: boolean;
  projectSettings: { path: string; name: string } | null;
} {
  return {
    showSettings: overlay.kind === "settings",
    showServers: overlay.kind === "servers",
    showUsage: overlay.kind === "usage",
    showDocs: overlay.kind === "docs",
    projectSettings: overlay.kind === "project" ? { path: overlay.path, name: overlay.name } : null,
  };
}

/** Usage and servers hide the chat and its tab bar. Settings is a tab. Project settings floats over the chat. */
export function overlayCoversChat(overlay: AppOverlay): boolean {
  return overlay.kind === "usage" || overlay.kind === "servers";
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
