/** Keep a fixed menu inside the viewport. Prefer opening down-right from the cursor. */

export function placeMenu(
  x: number,
  y: number,
  width: number,
  height: number,
  bounds: { width: number; height: number },
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, bounds.width - margin - width);
  const maxTop = Math.max(margin, bounds.height - margin - height);
  let left = x;
  let top = y;
  if (left + width > bounds.width - margin) left = x - width;
  if (top + height > bounds.height - margin) top = y - height;
  return {
    left: Math.min(Math.max(margin, left), maxLeft),
    top: Math.min(Math.max(margin, top), maxTop),
  };
}

/**
 * A popover beside a click. The near edge lines up with that point, with a
 * gap so the panel does not cover the thing that was clicked. It flips
 * above or to the left when that side would leave the window.
 */
export type PopupRect = { left: number; top: number; right: number; bottom: number };

export function placePopup(
  x: number,
  y: number,
  width: number,
  height: number,
  bounds: { width: number; height: number },
  gap = 8,
  margin = 8,
  /** When set, the popup sits outside this box instead of on the click itself. */
  rect?: PopupRect,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, bounds.width - margin - width);
  const maxTop = Math.max(margin, bounds.height - margin - height);
  const anchorTop = rect?.top ?? y;
  const anchorBottom = rect?.bottom ?? y;
  const below = anchorBottom + gap;
  const above = anchorTop - gap - height;
  const top = below + height <= bounds.height - margin || above < margin ? below : above;
  let left = x;
  if (left + width > bounds.width - margin) left = x - width;
  return {
    left: Math.min(Math.max(margin, left), maxLeft),
    top: Math.min(Math.max(margin, top), maxTop),
  };
}

/** Corner that stays on the cursor, so a context menu can scale out from the click. */
export function menuMotionOrigin(
  cursorX: number,
  cursorY: number,
  placed: { left: number; top: number },
  width: number,
  height: number,
): { originX: "left" | "right"; originY: "top" | "bottom" } {
  return {
    originX: placed.left + width <= cursorX + 0.5 ? "right" : "left",
    originY: placed.top + height <= cursorY + 0.5 ? "bottom" : "top",
  };
}
