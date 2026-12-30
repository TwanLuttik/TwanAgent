export type TipSide = "top" | "bottom" | "left" | "right";
type Box = { left: number; top: number; width: number; height: number };

const OPPOSITE: Record<TipSide, TipSide> = { top: "bottom", bottom: "top", left: "right", right: "left" };
const MAC_KEYS: Record<string, string> = { mod: "⌘", shift: "⇧", alt: "⌥", ctrl: "⌃", enter: "↵" };
const OTHER_KEYS: Record<string, string> = { mod: "Ctrl", shift: "Shift", alt: "Alt", ctrl: "Ctrl", enter: "Enter" };

/** "mod+shift+N" becomes one label per key. */
export function tipKeys(keys: string | undefined, mac: boolean): string[] {
  if (!keys) return [];
  const parts = keys.split(/\+(?=.)/);
  // macOS writes Shift and Option before Command.
  if (mac) parts.sort((a, b) => rank(a) - rank(b));
  const names = mac ? MAC_KEYS : OTHER_KEYS;
  return parts.map((part) => names[part] ?? part);
}

function rank(part: string): number {
  return part === "ctrl" ? 0 : part === "alt" ? 1 : part === "shift" ? 2 : part === "mod" ? 3 : 4;
}

/** Mark an element for the shared tooltip. Spread the result on it. */
export function tip(
  label: string | undefined,
  options: { keys?: string; detail?: string; side?: TipSide } = {},
): Record<string, string | undefined> {
  if (!label) return {};
  return {
    "data-tip": label,
    "data-tip-keys": options.keys,
    "data-tip-detail": options.detail || undefined,
    "data-tip-side": options.side,
  };
}

export function asTipSide(value: string | undefined): TipSide | undefined {
  return value && value in OPPOSITE ? (value as TipSide) : undefined;
}

/** Beside the anchor, flipped when there is no room, and kept inside the window. */
export function placeTip(
  anchor: Box,
  size: { width: number; height: number },
  bounds: { width: number; height: number },
  wanted: TipSide,
  gap = 8,
  margin = 8,
): { left: number; top: number; side: TipSide } {
  const x = anchor.left + anchor.width / 2 - size.width / 2;
  const y = anchor.top + anchor.height / 2 - size.height / 2;
  const at: Record<TipSide, { left: number; top: number }> = {
    top: { left: x, top: anchor.top - gap - size.height },
    bottom: { left: x, top: anchor.top + anchor.height + gap },
    left: { left: anchor.left - gap - size.width, top: y },
    right: { left: anchor.left + anchor.width + gap, top: y },
  };
  const fits = (side: TipSide) => {
    const spot = at[side];
    if (side === "top" || side === "bottom") return spot.top >= margin && spot.top + size.height <= bounds.height - margin;
    return spot.left >= margin && spot.left + size.width <= bounds.width - margin;
  };
  const side = fits(wanted) || !fits(OPPOSITE[wanted]) ? wanted : OPPOSITE[wanted];
  const clamp = (value: number, length: number, room: number) =>
    Math.round(Math.max(margin, Math.min(value, room - margin - length)));
  return { left: clamp(at[side].left, size.width, bounds.width), top: clamp(at[side].top, size.height, bounds.height), side };
}
