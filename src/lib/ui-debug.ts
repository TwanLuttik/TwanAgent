/** Live UI tweaks for dev builds. Nothing here is saved as the user's theme. */

export const UI_DEBUG_KEY = "twanagent.ui-debug";

export const DEBUG_COLORS = [
  { id: "canvas", label: "Canvas", css: "--color-canvas" },
  { id: "sidebar", label: "Sidebar", css: "--color-sidebar" },
  { id: "panel", label: "Panel", css: "--color-panel" },
  { id: "ink", label: "Text", css: "--color-ink" },
  { id: "muted", label: "Muted", css: "--color-muted" },
  { id: "accent", label: "Accent", css: "--color-accent" },
  { id: "line", label: "Line", css: "--color-line" },
] as const;

export type DebugColorId = (typeof DEBUG_COLORS)[number]["id"];

export type UiDebugState = {
  text: number;
  radius: number;
  space: number;
  colors: Partial<Record<DebugColorId, string>>;
};

export type UiDebugVars = {
  set: Record<string, string>;
  remove: string[];
};

const METRIC_VARS = ["--ui-text", "--ui-radius", "--spacing"] as const;

let enabled = false;

export function defaultUiDebug(): UiDebugState {
  return { text: 13, radius: 1, space: 1, colors: {} };
}

function clamp(value: unknown, min: number, max: number, fallback: number, places: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = 10 ** places;
  return Math.round(clamped * factor) / factor;
}

function cleanHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw.toLowerCase() : null;
}

export function sanitizeUiDebug(raw: unknown): UiDebugState {
  const base = defaultUiDebug();
  if (!raw || typeof raw !== "object") return base;
  const row = raw as Record<string, unknown>;
  const colors: UiDebugState["colors"] = {};
  if (row.colors && typeof row.colors === "object") {
    const bag = row.colors as Record<string, unknown>;
    for (const color of DEBUG_COLORS) {
      const hex = cleanHex(bag[color.id]);
      if (hex) colors[color.id] = hex;
    }
  }
  return {
    text: clamp(row.text, 11, 18, base.text, 0),
    radius: clamp(row.radius, 0, 2, base.radius, 2),
    space: clamp(row.space, 0.6, 1.6, base.space, 2),
    colors,
  };
}

/** CSS variables for one state. `--spacing` is removed at scale 1 so Tailwind's own value returns. */
export function uiDebugVars(state: UiDebugState): UiDebugVars {
  const clean = sanitizeUiDebug(state);
  const set: Record<string, string> = {
    "--ui-text": `${clean.text}px`,
    "--ui-radius": String(clean.radius),
  };
  const remove: string[] = [];
  if (clean.space === 1) remove.push("--spacing");
  else set["--spacing"] = `calc(0.25rem * ${clean.space})`;
  for (const color of DEBUG_COLORS) {
    const value = clean.colors[color.id];
    if (value) set[color.css] = value;
  }
  return { set, remove };
}

export function storedUiDebug(): UiDebugState | null {
  if (typeof localStorage === "undefined") return null;
  const raw = localStorage.getItem(UI_DEBUG_KEY);
  if (!raw) return null;
  try {
    return sanitizeUiDebug(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function loadUiDebug(): UiDebugState {
  return storedUiDebug() ?? defaultUiDebug();
}

export function paintUiDebug(state: UiDebugState, root: HTMLElement = document.documentElement): void {
  const { set, remove } = uiDebugVars(state);
  for (const name of remove) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(set)) root.style.setProperty(name, value);
}

export function saveUiDebug(state: UiDebugState): void {
  const clean = sanitizeUiDebug(state);
  localStorage.setItem(UI_DEBUG_KEY, JSON.stringify(clean));
  if (typeof document === "undefined") return;
  paintUiDebug(clean);
}

/** Called after the real theme is applied, so a dev override stays on top. */
export function reapplyUiDebug(): void {
  if (!enabled || typeof document === "undefined") return;
  const stored = storedUiDebug();
  if (!stored) return;
  paintUiDebug(stored);
}

export function enableUiDebug(): void {
  enabled = true;
  reapplyUiDebug();
}

export function clearUiDebug(root: HTMLElement = document.documentElement): void {
  localStorage.removeItem(UI_DEBUG_KEY);
  for (const name of METRIC_VARS) root.style.removeProperty(name);
  for (const color of DEBUG_COLORS) root.style.removeProperty(color.css);
}
