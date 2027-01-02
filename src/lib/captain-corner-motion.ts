import { CORNER_WIDTH } from "./captain-corner.ts";

/** How the corner card moves. */

export const CORNER_EASE = [0.22, 1, 0.36, 1] as const;
export const CORNER_EASE_CSS = `cubic-bezier(${CORNER_EASE.join(", ")})`;
/** Seconds. */
export const CORNER_MOVE = 0.26;
export const CORNER_FADE = 0.16;
/** How long leaving content stays mounted. */
export const CORNER_LEAVE_MS = 280;
/** A chat that just opened is still filling in. Its card lands in place. */
export const CORNER_SETTLE_MS = 900;
/** Least time between two animated swaps of one line, so busy status text stays calm. */
export const CORNER_SWAP_MS = 1200;
export const CORNER_PANEL = 416;

export type CornerShape = "bar" | "full" | "panel";

/** Width the card is headed for, whatever width it is drawn at right now. */
export function cornerWidth(shape: CornerShape, bar: number, room: number): number {
  const want = shape === "panel" ? CORNER_PANEL : shape === "full" ? CORNER_WIDTH : bar;
  return Math.ceil(room > 0 ? Math.min(want, room) : want);
}

/** Natural width of a row from its parts, so a row stretched mid-animation still measures true. */
export function rowWidth(parts: readonly number[], gap: number, padding: number): number {
  return parts.reduce((sum, part) => sum + part, padding + gap * Math.max(0, parts.length - 1));
}

/** Holds motion back while a chat settles. A deliberate action ends the wait. */
export function settleGate(now: number, wait = CORNER_SETTLE_MS) {
  let until = now + wait;
  return {
    hold: (at: number) => void (until = at + wait),
    release: () => void (until = 0),
    open: (at: number) => at >= until,
  };
}

/** Whether a change of one line is worth animating. */
export function swapDue(before: string, after: string, last: number, now: number): boolean {
  return before !== after && now - last >= CORNER_SWAP_MS;
}

type Box = { left: number; width: number };

/** Where the feed column sits in the pane. */
export function columnBox(stage: number, shift: Box | null, max = 720): Box {
  if (shift) return shift;
  const width = Math.min(max, stage);
  return { left: (stage - width) / 2, width };
}

/** How far content has to start from its new place to glide there. */
export function glideFrom(before: Box, after: Box): number {
  const delta = before.left + before.width / 2 - (after.left + after.width / 2);
  return Math.abs(delta) < 1 ? 0 : Math.round(delta);
}

/** One keyed child of a list whose rows fold away before they go. */
export type PresenceRow<T> = { key: string; node: T; leaving: boolean; enters: boolean };

/**
 * The rows to draw now. Rows that went stay in their old place while they leave,
 * and rows that came after the first draw ease in.
 */
export function presenceRows<T>(before: readonly PresenceRow<T>[] | null, next: readonly { key: string; node: T }[], keep: boolean): PresenceRow<T>[] {
  if (!before) return next.map(({ key, node }) => ({ key, node, leaving: false, enters: false }));
  const old = new Map(before.map((row) => [row.key, row]));
  const out: PresenceRow<T>[] = next.map(({ key, node }) => ({ key, node, leaving: false, enters: old.get(key)?.enters ?? true }));
  if (!keep) return out;
  const here = new Set(next.map((row) => row.key));
  before.forEach((row, i) => {
    if (here.has(row.key)) return;
    // Right after the row that stood before it.
    let at = 0;
    for (let j = i - 1; j >= 0 && !at; j--) at = out.findIndex((r) => r.key === before[j].key) + 1;
    out.splice(at, 0, { ...row, leaving: true });
  });
  return out;
}
