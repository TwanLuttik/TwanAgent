import { reapplyUiDebug } from "./ui-debug.ts";

export type ThemeMode = "light" | "dark";

export type PresetId = "agents" | "carbon" | "day" | "mist";

export type ThemeTokens = {
  canvas: string;
  sidebar: string;
  panel: string;
  inset: string;
  line: string;
  ink: string;
  muted: string;
  accent: string;
  accentHover: string;
  onAccent: string;
  select: string;
  wash: string;
  washStrong: string;
  ok: string;
  err: string;
  warn: string;
  shadowCard: string;
};

export type CustomColors = {
  accent: string;
  canvas?: string;
  sidebar?: string;
};

export type ThemeSelection =
  | { id: PresetId }
  | ({ id: "custom"; mode: ThemeMode } & CustomColors);

export type Rgb = { r: number; g: number; b: number };

const KEY = "twanagent.theme";
/** Set once Agents has been offered as the shell. A later choice sticks. */
const SHELL_KEY = "twanagent.shell";
export const THEME_SETTING_KEY = "appearance.theme";
const DEFAULT_ACCENT = "#346bf1";

export const STATUS = {
  ok: "#34c759",
  err: "#ff3b30",
  warn: "#ff9f0a",
} as const;

const AGENTS_WASH = {
  wash: "rgb(255 255 255 / 0.07)",
  washStrong: "rgb(255 255 255 / 0.10)",
  shadowCard: "0 0 0 transparent",
} as const;

const DAY_WASH = {
  wash: "rgb(0 0 0 / 0.05)",
  washStrong: "rgb(0 0 0 / 0.08)",
  shadowCard: "0 0 0 transparent",
} as const;

/** T3 Code black. The sidebar is pure black, the page a step up, cards another. */
const AGENTS_NEUTRALS = {
  canvas: "#0a0a0a",
  sidebar: "#000000",
  panel: "#111111",
  inset: "#1e1e1e",
  line: "#191919",
  ink: "#f5f5f5",
  muted: "#818181",
  select: "#111111",
  ...STATUS,
  ...AGENTS_WASH,
} as const;

/** Agents lifted off pure black. Same blue, same steps, charcoal instead of OLED black. */
const CARBON_NEUTRALS = {
  canvas: "#1e1e1e",
  sidebar: "#141414",
  panel: "#252525",
  inset: "#323232",
  line: "#2d2d2d",
  ink: "#f5f5f5",
  muted: "#8a8a8a",
  select: "#252525",
  ...STATUS,
  ...AGENTS_WASH,
} as const;

/** Agents in daylight. The sidebar sits under the page and cards lift to white. */
const DAY_NEUTRALS = {
  canvas: "#f5f5f5",
  sidebar: "#ececec",
  panel: "#ffffff",
  inset: "#e8e8e8",
  line: "#e0e0e0",
  ink: "#0a0a0a",
  muted: "#6e6e6e",
  select: "#e4e4e4",
  ...STATUS,
  ...DAY_WASH,
} as const;

/** Day, with the agents blue cooled into the grays. */
const MIST_NEUTRALS = {
  canvas: "#f4f6fa",
  sidebar: "#e6e9f2",
  panel: "#ffffff",
  inset: "#e3e7f1",
  line: "#d7dce8",
  ink: "#12141c",
  muted: "#60677a",
  select: "#dde3f3",
  ...STATUS,
  wash: "rgb(20 28 48 / 0.05)",
  washStrong: "rgb(20 28 48 / 0.08)",
  shadowCard: "0 0 0 transparent",
} as const;

const AGENTS_ACCENT = {
  accent: "#346bf1",
  accentHover: "#3061d9",
  onAccent: "#ffffff",
} as const;

export const PRESETS: Record<PresetId, ThemeTokens> = {
  agents: { ...AGENTS_NEUTRALS, ...AGENTS_ACCENT },
  carbon: { ...CARBON_NEUTRALS, ...AGENTS_ACCENT },
  day: { ...DAY_NEUTRALS, ...AGENTS_ACCENT },
  mist: { ...MIST_NEUTRALS, ...AGENTS_ACCENT },
};

export const PRESET_META: { id: PresetId; label: string; mode: ThemeMode }[] = [
  { id: "agents", label: "Agents", mode: "dark" },
  { id: "carbon", label: "Carbon", mode: "dark" },
  { id: "day", label: "Day", mode: "light" },
  { id: "mist", label: "Mist", mode: "light" },
];

const PRESET_IDS = new Set<string>(PRESET_META.map((p) => p.id));

export function parseHex(raw: string): Rgb | null {
  let s = raw.trim();
  if (s.startsWith("#")) s = s.slice(1);
  if (s.length === 3 && /^[0-9a-fA-F]{3}$/.test(s)) {
    s = `${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`;
  }
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return null;
  return {
    r: Number.parseInt(s.slice(0, 2), 16),
    g: Number.parseInt(s.slice(2, 4), 16),
    b: Number.parseInt(s.slice(4, 6), 16),
  };
}

export function toHex({ r, g, b }: Rgb): string {
  const byte = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

export function parseAccent(raw: string): string | null {
  const rgb = parseHex(raw);
  return rgb ? toHex(rgb) : null;
}

function luminance({ r, g, b }: Rgb): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function shift(c: Rgb, amount: number): Rgb {
  const mixCh = (v: number) => (amount >= 0 ? v + (255 - v) * amount : v * (1 + amount));
  return { r: mixCh(c.r), g: mixCh(c.g), b: mixCh(c.b) };
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  };
}

function selectFill(accent: Rgb, canvas: Rgb, dark: boolean): string {
  if (!dark) return toHex(mix(accent, { r: 255, g: 255, b: 255 }, 0.84));
  let fill = mix(accent, canvas, 0.88);
  if (luminance(fill) > 0.14) fill = mix(fill, { r: 14, g: 14, b: 16 }, 0.45);
  return toHex(fill);
}

function usableAccent(rgb: Rgb, mode: ThemeMode): Rgb {
  const L = luminance(rgb);
  if (mode === "light" && L > 0.65) return shift(rgb, -0.35);
  if (mode === "dark" && L < 0.2) return shift(rgb, 0.4);
  return rgb;
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

/** Agents blue. Random accents stay on this hue instead of walking the color wheel. */
const AGENTS_HUE = 222;

/** How far Agents lifts panel, line, and inset off its canvas. */
const AGENTS_STEP = {
  panel: 7 / 245,
  line: 15 / 245,
  inset: 20 / 245,
} as const;

/** How far Day drops line and inset from its canvas. Cards lift to white. */
const DAY_STEP = {
  line: (224 - 245) / 245,
  inset: (232 - 245) / 245,
} as const;

/**
 * A fresh custom palette in the Agents family.
 * Accents orbit #346bf1. Surfaces stay on the neutral ramp: near-black with a
 * darker sidebar, or daylight with a sidebar under the page.
 */
export function randomCustomTheme(
  mode?: ThemeMode,
  rand: () => number = Math.random,
): Extract<ThemeSelection, { id: "custom" }> {
  const chosen: ThemeMode = mode ?? (rand() < 0.5 ? "light" : "dark");
  const light = chosen === "light";
  const hue = AGENTS_HUE + (rand() - 0.5) * 24;
  const surfaceSat = rand() * 0.04;
  const canvasL = light ? 0.955 + rand() * 0.02 : 0.032 + rand() * 0.04;
  const sidebarL = light
    ? Math.max(0.9, canvasL - 0.028 - rand() * 0.025)
    : Math.max(0, canvasL - 0.02 - rand() * 0.02);
  return {
    id: "custom",
    mode: chosen,
    accent: toHex(hslToRgb(hue, 0.8 + rand() * 0.12, light ? 0.5 + rand() * 0.06 : 0.54 + rand() * 0.08)),
    canvas: toHex(hslToRgb(hue, surfaceSat, canvasL)),
    sidebar: toHex(hslToRgb(hue, Math.min(0.05, surfaceSat + 0.012), sidebarL)),
  };
}

export function surfacesFor(mode: ThemeMode): { canvas: string; sidebar: string } {
  const n = mode === "light" ? DAY_NEUTRALS : AGENTS_NEUTRALS;
  return { canvas: n.canvas, sidebar: n.sidebar };
}

function surfacesFromCanvas(canvas: Rgb) {
  const dark = luminance(canvas) < 0.45;
  if (dark) {
    return {
      canvas: toHex(canvas),
      panel: toHex(shift(canvas, AGENTS_STEP.panel)),
      inset: toHex(shift(canvas, AGENTS_STEP.inset)),
      line: toHex(shift(canvas, AGENTS_STEP.line)),
      ink: AGENTS_NEUTRALS.ink,
      muted: AGENTS_NEUTRALS.muted,
      ...AGENTS_WASH,
    };
  }
  return {
    canvas: toHex(canvas),
    panel: toHex(shift(canvas, 1)),
    inset: toHex(shift(canvas, DAY_STEP.inset)),
    line: toHex(shift(canvas, DAY_STEP.line)),
    ink: DAY_NEUTRALS.ink,
    muted: DAY_NEUTRALS.muted,
    ...DAY_WASH,
  };
}

export function generateTheme(mode: ThemeMode, colors: string | CustomColors): ThemeTokens {
  const extras = typeof colors === "string" ? { accent: colors } : colors;
  const parsed = parseHex(extras.accent) ?? parseHex(DEFAULT_ACCENT)!;
  const accent = usableAccent(parsed, mode);
  const hover = shift(accent, mode === "light" ? -0.14 : 0.16);
  const base = mode === "light" ? DAY_NEUTRALS : AGENTS_NEUTRALS;
  const canvas = extras.canvas ? parseHex(extras.canvas) : null;
  const sidebar = extras.sidebar ? parseAccent(extras.sidebar) : null;
  const surface = canvas ? surfacesFromCanvas(canvas) : null;
  const canvasRgb = canvas ?? parseHex(base.canvas)!;
  const darkSurface = surface ? luminance(canvasRgb) < 0.45 : mode === "dark";
  return {
    ...base,
    ...(surface ?? {}),
    ...(sidebar ? { sidebar } : {}),
    accent: toHex(accent),
    accentHover: toHex(hover),
    onAccent: luminance(accent) > 0.55 ? "#1c1c1e" : "#ffffff",
    select: selectFill(accent, canvasRgb, darkSurface),
  };
}

export function tokensFor(sel: ThemeSelection): ThemeTokens {
  if (sel.id === "custom") return generateTheme(sel.mode, sel);
  return PRESETS[sel.id];
}

export function modeOf(sel: ThemeSelection): ThemeMode {
  if (sel.id === "custom") return sel.mode;
  return PRESET_META.find((p) => p.id === sel.id)?.mode ?? "light";
}

export type ThemeShare = {
  mode: ThemeMode;
  accent: string;
  canvas: string;
  sidebar: string;
};

/** One line someone can paste into a chat. `twanagent-theme dark #836ed8 #1a191f #23222b`. */
export function exportThemeText(theme: ThemeShare): string {
  return `twanagent-theme ${theme.mode} ${theme.accent} ${theme.canvas} ${theme.sidebar}`;
}

/**
 * Read a shared theme. Accepts the one-line form, `key: value` lines, or JSON
 * with mode, accent, and background or canvas, plus sidebar.
 */
export function importThemeText(raw: string): Extract<ThemeSelection, { id: "custom" }> | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as { mode?: unknown; accent?: unknown; canvas?: unknown; background?: unknown; sidebar?: unknown };
      return themeFromFields(parsed.mode, parsed.accent, parsed.canvas ?? parsed.background, parsed.sidebar);
    } catch {
      return null;
    }
  }
  if (/^[a-z]+\s*:/im.test(text) && !/^twanagent-theme\b/i.test(text)) {
    const fields: Record<string, string> = {};
    for (const line of text.split(/\n+/)) {
      const split = line.indexOf(":");
      if (split < 0) continue;
      fields[line.slice(0, split).trim().toLowerCase()] = line.slice(split + 1).trim();
    }
    return themeFromFields(fields.mode, fields.accent, fields.canvas ?? fields.background, fields.sidebar);
  }
  const parts = text.replace(/^twanagent-theme\s+/i, "").split(/[\s,]+/).filter(Boolean);
  if (parts.length < 4) return null;
  return themeFromFields(parts[0], parts[1], parts[2], parts[3]);
}

function themeFromFields(
  mode: unknown,
  accent: unknown,
  canvas: unknown,
  sidebar: unknown,
): Extract<ThemeSelection, { id: "custom" }> | null {
  if (mode !== "light" && mode !== "dark") return null;
  const accentHex = parseAccent(String(accent ?? ""));
  const canvasHex = parseAccent(String(canvas ?? ""));
  const sidebarHex = parseAccent(String(sidebar ?? ""));
  if (!accentHex || !canvasHex || !sidebarHex) return null;
  return { id: "custom", mode, accent: accentHex, canvas: canvasHex, sidebar: sidebarHex };
}

export function toCustom(sel: ThemeSelection): Extract<ThemeSelection, { id: "custom" }> {
  if (sel.id === "custom") return sel;
  const preset = PRESETS[sel.id];
  const meta = PRESET_META.find((p) => p.id === sel.id);
  return {
    id: "custom",
    mode: meta?.mode ?? "light",
    accent: preset.accent,
    canvas: preset.canvas,
    sidebar: preset.sidebar,
  };
}

/** Colors worth sending to someone else, including a preset written as a custom theme. */
export function themeShare(sel: ThemeSelection): ThemeShare {
  const theme = toCustom(sel);
  const surfaces = surfacesFor(theme.mode);
  return {
    mode: theme.mode,
    accent: theme.accent,
    canvas: theme.canvas ?? surfaces.canvas,
    sidebar: theme.sidebar ?? surfaces.sidebar,
  };
}

const VAR_MAP: { token: keyof ThemeTokens; css: string }[] = [
  { token: "canvas", css: "--color-canvas" },
  { token: "sidebar", css: "--color-sidebar" },
  { token: "panel", css: "--color-panel" },
  { token: "inset", css: "--color-inset" },
  { token: "line", css: "--color-line" },
  { token: "ink", css: "--color-ink" },
  { token: "muted", css: "--color-muted" },
  { token: "accent", css: "--color-accent" },
  { token: "accentHover", css: "--color-accent-hover" },
  { token: "onAccent", css: "--color-on-accent" },
  { token: "select", css: "--color-select" },
  { token: "wash", css: "--color-wash" },
  { token: "washStrong", css: "--color-wash-strong" },
  { token: "ok", css: "--color-ok" },
  { token: "err", css: "--color-err" },
  { token: "warn", css: "--color-warn" },
  { token: "shadowCard", css: "--shadow-card" },
];

export function applyTheme(sel: ThemeSelection): void {
  const root = document.documentElement;
  const tokens = tokensFor(sel);
  const mode = modeOf(sel);
  for (const { token, css } of VAR_MAP) {
    root.style.setProperty(css, tokens[token]);
  }
  root.style.colorScheme = mode;
  root.dataset.theme = sel.id;
  root.dataset.themeMode = mode;
  reapplyUiDebug();
}

type StoredCustom = { mode: ThemeMode } & CustomColors;
type StoredTheme = { id: PresetId | "custom"; custom?: StoredCustom };

function readCustom(raw: unknown): StoredCustom | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as { mode?: unknown; accent?: unknown; canvas?: unknown; sidebar?: unknown };
  const accent = parseAccent(String(rec.accent ?? ""));
  if (!accent) return undefined;
  const canvas = rec.canvas != null ? parseAccent(String(rec.canvas)) : undefined;
  const sidebar = rec.sidebar != null ? parseAccent(String(rec.sidebar)) : undefined;
  return {
    mode: rec.mode === "dark" ? "dark" : "light",
    accent,
    ...(canvas ? { canvas } : {}),
    ...(sidebar ? { sidebar } : {}),
  };
}

export function parseStoredTheme(rawText: string | null | undefined): StoredTheme {
  try {
    const raw = JSON.parse(rawText ?? "");
    if (!raw || typeof raw !== "object") return { id: "agents" };
    const custom = readCustom(raw.custom) ?? (raw.id === "custom" ? readCustom(raw) : undefined);
    if (raw.id === "custom" && custom) return { id: "custom", custom };
    if (PRESET_IDS.has(raw.id)) return { id: raw.id as PresetId, custom };
  } catch {
    /* default */
  }
  return { id: "agents" };
}

/**
 * Nothing saved yet lands on Agents once. A later choice sticks.
 * Presets this build removed also parse as Agents.
 */
export function themeForShell(raw: string | null | undefined): { selection: ThemeSelection; migrated: boolean } {
  const sel = selectionFromStored(parseStoredTheme(raw));
  let introduced = false;
  try {
    introduced = localStorage.getItem(SHELL_KEY) === "agents";
  } catch {
    introduced = false;
  }
  if (!introduced && (raw == null || raw === "")) {
    return { selection: { id: "agents" }, migrated: true };
  }
  return { selection: sel, migrated: false };
}

export function markAgentsShell(): void {
  localStorage.setItem(SHELL_KEY, "agents");
}

function readStored(): StoredTheme {
  return parseStoredTheme(localStorage.getItem(KEY));
}

export function selectionFromStored(stored: StoredTheme): ThemeSelection {
  if (stored.id === "custom" && stored.custom) {
    return { id: "custom", ...stored.custom };
  }
  return { id: stored.id === "custom" ? "agents" : stored.id };
}

export function serializeTheme(sel: ThemeSelection): string {
  const prev = readStored();
  const custom: StoredCustom | undefined =
    sel.id === "custom"
      ? {
          mode: sel.mode,
          accent: sel.accent,
          ...(sel.canvas ? { canvas: sel.canvas } : {}),
          ...(sel.sidebar ? { sidebar: sel.sidebar } : {}),
        }
      : prev.custom;
  const stored: StoredTheme = custom ? { id: sel.id, custom } : { id: sel.id };
  return JSON.stringify(stored);
}

export function loadTheme(): ThemeSelection {
  return selectionFromStored(readStored());
}

export function applyStoredTheme(raw: string | null | undefined): ThemeSelection {
  const stored = parseStoredTheme(raw);
  const sel = selectionFromStored(stored);
  localStorage.setItem(KEY, JSON.stringify(stored.custom ? { id: stored.id, custom: stored.custom } : { id: stored.id }));
  applyTheme(sel);
  return sel;
}

export function loadStoredCustom(): StoredCustom | null {
  return readStored().custom ?? null;
}

export function saveTheme(sel: ThemeSelection): void {
  localStorage.setItem(KEY, serializeTheme(sel));
}

export function setTheme(sel: ThemeSelection): void {
  saveTheme(sel);
  applyTheme(sel);
  void import("./tauri.ts")
    .then((api) => api.setAppSetting(THEME_SETTING_KEY, serializeTheme(sel)))
    .catch(() => undefined);
}
