const waiting = new Map<Element, () => void>();
let observer: ResizeObserver | null = null;

/**
 * Measure `el` once the browser has laid it out, and again whenever it resizes.
 * Reading sizes in a layout effect forces a layout per row, including rows that
 * `content-visibility` would have skipped. This runs after layout and before paint.
 */
export function afterLayout(el: Element, measure: () => void): () => void {
  if (typeof ResizeObserver === "undefined") {
    measure();
    return () => {};
  }
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      // Skipped or hidden content has no box to measure.
      if (entry.contentRect.width <= 0 && entry.contentRect.height <= 0) continue;
      waiting.get(entry.target)?.();
    }
  });
  waiting.set(el, measure);
  observer.observe(el);
  return () => {
    if (waiting.get(el) !== measure) return;
    waiting.delete(el);
    observer?.unobserve(el);
  };
}
