import { colorBlend, hueTurn, lchToRgb, rgbToLch } from "./oklch.ts";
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

export type CustomTheme = { id: "custom"; mode: ThemeMode } & CustomColors;

export type ThemeSelection = { id: PresetId } | CustomTheme;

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

const lch = (l: number, c: number, h: number) => toHex(lchToRgb({ l, c, h: ((h % 360) + 360) % 360 }));

/** Relative luminance of a hex color, as the contrast formula uses it. */
export function relativeLuminance(hex: string): number {
  return luminance(parseHex(hex) ?? { r: 0, g: 0, b: 0 });
}

/**
 * An accent of this hue that reads on the mode's surfaces and that
 * `generateTheme` shows unchanged.
 */
function accentFor(mode: ThemeMode, h: number, l: number, c: number): string {
  const [lo, hi] = mode === "light" ? [0.08, 0.24] : [0.23, 0.62];
  let at = l;
  let hex = lch(at, c, h);
  for (let i = 0; i < 40; i++) {
    const L = relativeLuminance(hex);
    if (L < lo) at += 0.01;
    else if (L > hi) at -= 0.01;
    else break;
    hex = lch(at, c, h);
  }
  return hex;
}

/** How far the surfaces' hue sits from the accent's, and how much tint that distance can carry. */
function harmony(rand: () => number): { turn: number; weight: number } {
  const roll = rand();
  const side = rand() < 0.5 ? -1 : 1;
  if (roll < 0.5) return { turn: (rand() - 0.5) * 16, weight: 1 };
  if (roll < 0.85) return { turn: side * (25 + rand() * 25), weight: 0.9 };
  return { turn: 180 + (rand() - 0.5) * 40, weight: 0.55 };
}

/**
 * A fresh custom palette from anywhere on the color wheel.
 * The accent is vivid at an even perceived lightness. Background and sidebar
 * share one soft tint that agrees with it, the sidebar a step darker.
 * `avoid` is the accent shown now, so the next one looks clearly different.
 */
export function randomCustomTheme(
  mode?: ThemeMode,
  rand: () => number = Math.random,
  avoid?: string,
): CustomTheme {
  const chosen: ThemeMode = mode ?? (rand() < 0.5 ? "light" : "dark");
  const light = chosen === "light";
  const before = avoid ? parseHex(avoid) : null;
  const prev = before ? rgbToLch(before) : null;
  const hue = prev && prev.c > 0.04 ? prev.h + 60 + rand() * 240 : rand() * 360;

  const accent = light
    ? accentFor(chosen, hue, 0.52 + rand() * 0.08, 0.12 + rand() * 0.08)
    : accentFor(chosen, hue, 0.68 + rand() * 0.12, 0.1 + rand() * 0.09);

  const { turn, weight } = harmony(rand);
  const tintHue = hue + turn;
  // Yellow-green grays turn muddy sooner than blues and reds.
  const muddy = Math.max(0, 1 - Math.abs(hueTurn(tintHue, 110)) / 40);
  const strength = weight * (1 - 0.45 * muddy);
  const tint = (light ? 0.006 + rand() * 0.014 : 0.01 + rand() * 0.022) * strength;
  const canvasL = light ? 0.965 + rand() * 0.015 : 0.16 + rand() * 0.08;
  const drop = light ? 0.025 + rand() * 0.02 : 0.03 + rand() * 0.02;
  return {
    id: "custom",
    mode: chosen,
    accent,
    canvas: lch(canvasL, tint, tintHue),
    sidebar: lch(canvasL - drop, tint * 1.25, tintHue),
  };
}

/** The same palette carried over to the other mode, keeping its hues. */
export function flipCustomTheme(theme: ThemeShare, mode: ThemeMode): CustomTheme {
  const light = mode === "light";
  const accent = rgbToLch(parseHex(theme.accent) ?? parseHex(DEFAULT_ACCENT)!);
  const canvas = rgbToLch(parseHex(theme.canvas) ?? { r: 0, g: 0, b: 0 });
  const sidebar = rgbToLch(parseHex(theme.sidebar) ?? { r: 0, g: 0, b: 0 });
  const plain = surfacesFor(mode);
  const tinted = Math.max(canvas.c, sidebar.c) >= 0.004;
  const carry = (from: typeof canvas, fallback: string, darkL: number) => {
    if (!tinted) return fallback;
    // Pure black holds no tint, so tinted dark surfaces sit a little above it.
    const l = light ? rgbToLch(parseHex(fallback)!).l : darkL;
    return lch(l, Math.min(light ? 0.03 : 0.045, from.c * (light ? 0.7 : 1.4)), from.h);
  };
  return {
    id: "custom",
    mode,
    accent:
      accent.c < 0.04
        ? theme.accent
        : accentFor(mode, accent.h, light ? Math.min(accent.l, 0.58) : Math.max(accent.l, 0.7), accent.c),
    canvas: carry(canvas, plain.canvas, 0.2),
    sidebar: carry(sidebar, plain.sidebar, 0.16),
  };
}

export function surfacesFor(mode: ThemeMode): { canvas: string; sidebar: string } {
  const n = mode === "light" ? DAY_NEUTRALS : AGENTS_NEUTRALS;
  return { canvas: n.canvas, sidebar: n.sidebar };
}

function surfacesFromCanvas(canvas: Rgb) {
  const dark = luminance(canvas) < 0.45;
  const { c, h } = rgbToLch(canvas);
  // Text and cards pick up a little of a tinted background. Neutral grays stay as they are.
  const tinted = (hex: string, share: number, cap: number, lift = 0) => {
    if (c < 0.004) return hex;
    const base = rgbToLch(parseHex(hex)!);
    return lch(base.l + lift, Math.min(cap, c * share), h);
  };
  if (dark) {
    return {
      canvas: toHex(canvas),
      panel: toHex(shift(canvas, AGENTS_STEP.panel)),
      inset: toHex(shift(canvas, AGENTS_STEP.inset)),
      line: toHex(shift(canvas, AGENTS_STEP.line)),
      ink: tinted(AGENTS_NEUTRALS.ink, 0.4, 0.012),
      muted: tinted(AGENTS_NEUTRALS.muted, 1, 0.03, 0.06),
      ...AGENTS_WASH,
    };
  }
  return {
    canvas: toHex(canvas),
    panel: tinted(toHex(shift(canvas, 1)), 0.4, 0.008, -0.008),
    inset: toHex(shift(canvas, DAY_STEP.inset)),
    line: toHex(shift(canvas, DAY_STEP.line)),
    ink: tinted(DAY_NEUTRALS.ink, 1, 0.025, 0.06),
    muted: tinted(DAY_NEUTRALS.muted, 1.2, 0.035, -0.03),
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
    onAccent: luminance(accent) > 0.4 ? "#1c1c1e" : "#ffffff",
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

export const THEME_FADE_MS = 600;

/** Blends every color token. Tokens that are not hex, such as washes, switch at once. */
export function themeBlend(from: ThemeTokens, to: ThemeTokens): (t: number) => ThemeTokens {
  const blends = VAR_MAP.flatMap(({ token }) => {
    if (from[token] === to[token]) return [];
    const a = parseHex(from[token]);
    const b = parseHex(to[token]);
    return a && b ? [{ token, at: colorBlend(a, b) }] : [];
  });
  return (t) => {
    if (t >= 1) return to;
    const out = { ...to };
    for (const { token, at } of blends) out[token] = toHex(at(Math.max(0, t)));
    return out;
  };
}

/** What the root shows now, which mid-fade is between two themes. */
let painted: ThemeTokens | null = null;
let fade = 0;

function paint(tokens: ThemeTokens) {
  const root = document.documentElement;
  for (const { token, css } of VAR_MAP) {
    if (painted?.[token] !== tokens[token] || !fade) root.style.setProperty(css, tokens[token]);
  }
  painted = tokens;
  reapplyUiDebug();
}

function stopFade() {
  if (fade) cancelAnimationFrame(fade);
  fade = 0;
}

function mark(sel: ThemeSelection) {
  const root = document.documentElement;
  const mode = modeOf(sel);
  root.style.colorScheme = mode;
  root.dataset.theme = sel.id;
  root.dataset.themeMode = mode;
}

export function applyTheme(sel: ThemeSelection): void {
  stopFade();
  paint(tokensFor(sel));
  mark(sel);
}

/**
 * Eases the whole app into the next theme. A switch between light and dark is
 * immediate, because text and background would meet in the middle.
 */
export function fadeTheme(sel: ThemeSelection): void {
  const to = tokensFor(sel);
  const from = painted;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const sameSide = from != null && (relativeLuminance(from.ink) > 0.5) === (relativeLuminance(to.ink) > 0.5);
  if (!from || still || !sameSide || document.hidden || document.documentElement.dataset.themeMode !== modeOf(sel)) {
    applyTheme(sel);
    return;
  }
  stopFade();
  mark(sel);
  const blend = themeBlend(from, to);
  const start = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, Math.max(0, (now - start) / THEME_FADE_MS));
    if (t >= 1) {
      applyTheme(sel);
      return;
    }
    paint(blend(t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2));
    fade = requestAnimationFrame(step);
  };
  fade = requestAnimationFrame(step);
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

export function setTheme(sel: ThemeSelection, { smooth = false }: { smooth?: boolean } = {}): void {
  saveTheme(sel);
  if (smooth) fadeTheme(sel);
  else applyTheme(sel);
  void import("./tauri.ts")
    .then((api) => api.setAppSetting(THEME_SETTING_KEY, serializeTheme(sel)))
    .catch(() => undefined);
}
