/** Share of the column's height where a blank chat centers its composer. */
export const COMPOSER_DOCK_CENTER = 0.34;
export const SPLIT_COMPOSER_DOCK_CENTER = 0.42;

/**
 * Top offset that centers the composer on `at` of the column, in whole pixels.
 * A percentage top plus `translateY(-50%)` lands between pixels, and WebKit
 * then draws the composited composer blurred.
 */
export function centeredDockTop(columnHeight: number, dockHeight: number, at = COMPOSER_DOCK_CENTER): number {
  return Math.round(columnHeight * at - dockHeight / 2);
}

export type ComposerDockState = { id: string; centered: boolean };

/**
 * The composer slides down when the chat it was centered in gets its first
 * message. Opening another chat puts it in place immediately.
 */
export function composerDockSlides(prev: ComposerDockState | null, next: ComposerDockState): boolean {
  return prev !== null && prev.id === next.id && prev.centered && !next.centered;
}
