/** Room kept beside a revealed tab, so the faded edge of the strip does not cover it. */
export const TAB_REVEAL_MARGIN = 32;

/**
 * Scroll offset that brings one tab fully into view.
 * `start` and `width` are the tab's place inside the scrolled content.
 * A tab that is already visible leaves the strip where it is.
 */
export function tabRevealOffset(view: {
  scrollLeft: number;
  viewWidth: number;
  contentWidth: number;
  start: number;
  width: number;
  margin?: number;
}): number {
  const { scrollLeft, viewWidth, contentWidth, start, width } = view;
  const max = Math.max(0, contentWidth - viewWidth);
  // A tab wider than the strip shows its beginning.
  const margin = Math.max(0, Math.min(view.margin ?? TAB_REVEAL_MARGIN, (viewWidth - width) / 2));
  const left = start - margin;
  const right = start + width + margin - viewWidth;
  let next = scrollLeft;
  if (width >= viewWidth || left < scrollLeft) next = left;
  else if (right > scrollLeft) next = right;
  return Math.round(Math.min(max, Math.max(0, next)));
}
