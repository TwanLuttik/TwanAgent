export const MODEL_MENU_EASE = [0.22, 1, 0.36, 1] as const;

export type MenuAnchor = { top: number; left: number; right: number; bottom: number };

/** Fixed position for a menu that must not live inside the composer. A border
 * inside that box changes its height, and a bottom-anchored composer jumps. */
export function readMenuAnchor(button: HTMLElement, menuHeight: number): { above: boolean; anchor: MenuAnchor } {
  const frame = button.getBoundingClientRect();
  return {
    above: frame.top - menuHeight - 6 >= 8,
    anchor: { top: frame.top, left: frame.left, right: frame.right, bottom: frame.bottom },
  };
}

export function sameMenuAnchor(prev: MenuAnchor | null, next: MenuAnchor): boolean {
  return prev != null && prev.top === next.top && prev.left === next.left && prev.right === next.right && prev.bottom === next.bottom;
}

export function menuFixedStyle(anchor: MenuAnchor, above: boolean, align: "left" | "right"): Record<string, string | number> {
  const edge = align === "right"
    ? { right: Math.max(8, window.innerWidth - anchor.right), left: "auto" }
    : { left: Math.max(8, anchor.left), right: "auto" };
  if (above) return { position: "fixed", top: "auto", bottom: Math.max(8, window.innerHeight - anchor.top + 4), ...edge };
  return { position: "fixed", top: anchor.bottom + 4, bottom: "auto", ...edge };
}

/** Scroll a menu list only. `scrollIntoView` also scrolls the composer and shifts it. */
export function scrollMenuRow(list: HTMLElement, row: HTMLElement) {
  const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  if (delta < 0) list.scrollTop += delta;
  else if (delta + row.offsetHeight > list.clientHeight) list.scrollTop += delta + row.offsetHeight - list.clientHeight;
}
