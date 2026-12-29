/** Characters kept for a preview. More than two lines hold even in a very wide pane. */
const PREVIEW_CHARS = 1200;
/** The live window grows to this before its start moves. */
const LIVE_WINDOW_MAX = 2400;

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The start of a finished thought. A two-line preview never shows more. */
export function thoughtHead(text: string): string {
  return flat(text.length > PREVIEW_CHARS * 2 ? text.slice(0, PREVIEW_CHARS * 2) : text).slice(0, PREVIEW_CHARS);
}

/**
 * Where the live preview starts. The start stays put while text arrives, so lines
 * wrap the same way, and jumps forward only when the window is too long.
 */
export function thoughtTailStart(text: string, start: number): number {
  const held = start <= text.length ? start : 0;
  if (text.length - held <= LIVE_WINDOW_MAX) return held;
  const from = text.length - PREVIEW_CHARS;
  const gap = text.slice(from, from + 200).search(/\s/);
  return gap < 0 ? from : from + gap + 1;
}

export function thoughtTail(text: string, start: number): string {
  return flat(start ? text.slice(start) : text);
}
