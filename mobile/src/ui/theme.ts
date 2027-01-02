import { Platform } from "react-native";
import { css, mix, type RGB } from "../lib/tint";

// Tokens from the desktop dark theme and story.css.
export const ink = (a: number) => `rgba(245,245,245,${a})`;

export const C = {
  canvas: "#0a0a0a",
  panel: "#111111",
  raised: "#1a1a1a",
  ink: "#f5f5f5",
  soft: ink(0.84),
  dim: ink(0.62),
  muted: "#8a8a8a",
  faint: ink(0.4),
  accent: "#346bf1",
  accentSoft: "#7d9ff3",
  ok: "#34c759",
  err: "#ff453a",
  warn: "#ff9f0a",
  fill: ink(0.05),
  hair: ink(0.08),
  rail: ink(0.13),
  node: "#424242",
  bubble: ink(0.11),
  well: "rgba(0,0,0,0.45)",
  glass: "#1c1c1c",
};

export const alpha = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};

export const mono = Platform.select({ ios: "Menlo", default: "monospace" });
export const GUTTER = 16;

const ROLES: Record<string, RGB> = {
  scout: [52, 199, 89],
  builder: [255, 159, 10],
  tester: [154, 83, 145],
  reviewer: [52, 107, 241],
  macro: [52, 107, 241],
};
export const roleRgb = (role: string): RGB => ROLES[role.toLowerCase()] ?? [150, 150, 150];
export const roleColors = (role: string) => {
  const c = roleRgb(role);
  return { fg: css(mix(c, [245, 245, 245], 0.25)), bg: css(mix([10, 10, 10], c, 0.2)), edge: css(c, 0.3) };
};
