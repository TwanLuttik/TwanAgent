/**
 * Capy-shaped chrome. Colors stay on the theme tokens.
 * Controls are 32px, radius 8. Cards and dialogs are a step larger.
 */

export const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-accent/30";

/** Background, border, and label ease together. Reduced motion keeps the change instant. */
export const controlTransition =
  "transition-[background-color,border-color,color,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";

export const fieldChrome =
  `h-8 w-full rounded-[8px] border border-line/80 bg-inset text-[13px] text-ink outline-none placeholder:text-muted focus:border-accent/70 focus:ring-2 focus:ring-accent/20 disabled:opacity-40 ${controlTransition}`;

export const fieldClass = `${fieldChrome} px-2.5`;

export const textareaClass =
  `min-h-16 w-full resize-y rounded-[8px] border border-line/80 bg-inset px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-muted focus:border-accent/70 focus:ring-2 focus:ring-accent/20 disabled:opacity-40 ${controlTransition}`;

export const searchFieldClass = `${fieldChrome} pr-2.5 pl-8`;

export const dialogScrimClass = "bg-black/55";

export const dialogOverlayClass = `fixed inset-0 flex items-center justify-center p-4 ${dialogScrimClass}`;

/** Dialog face. The modal panel clips; a hover card does not, so the pointer can cross the gap. */
export const dialogSurfaceClass =
  "rounded-[12px] border border-line/70 bg-canvas text-ink shadow-[0_24px_48px_-20px_rgb(0_0_0/0.28)] outline-none";

export const dialogPanelClass = `overflow-hidden ${dialogSurfaceClass}`;

export const menuSurfaceClass =
  "rounded-[10px] border border-line/70 bg-canvas shadow-[0_12px_32px_-12px_rgb(0_0_0/0.22)]";

export const menuPanelClass = `${menuSurfaceClass} p-1`;

export const menuItemClass =
  `flex w-full items-center gap-2 rounded-[5px] px-2 py-1 text-left text-[13px] hover:bg-wash disabled:cursor-default disabled:opacity-40 ${controlTransition}`;

export const optionRowClass = `flex w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left text-[13px] ${controlTransition}`;

export const optionOnClass = `bg-select text-ink ${controlTransition}`;

export const optionOffClass = `text-ink/85 hover:bg-wash ${controlTransition}`;

export const iconButtonClass =
  `inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-muted hover:bg-wash hover:text-ink disabled:cursor-default disabled:opacity-40 ${controlTransition}`;

export const popoverClass =
  "rounded-[10px] border border-line/70 bg-canvas shadow-[0_12px_32px_-12px_rgb(0_0_0/0.22)]";

/** Raised surface for docks, toasts, and command output. */
export const cardClass =
  "overflow-hidden rounded-[12px] border border-line/60 bg-panel";

/** Chat message. Same radius as a dialog, without the shadow. */
export const bubbleClass = "rounded-[12px] border border-line/50 bg-panel";

/** Composer box. Frosted glass with soft corners; the surface is drawn in index.css. */
export const composerShellClass = "composer-shell";

/** Round icon control in the composer toolbar. */
export const composerIconClass =
  `flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full disabled:cursor-default ${controlTransition} ${focusRing}`;

/** Chip in the composer toolbar. Hover and state colors are added by each chip. */
export const composerChipClass =
  `flex h-7 cursor-pointer items-center gap-1 rounded-full px-2 text-[11px] ${controlTransition} ${focusRing}`;

export function chipStateClass(open: boolean): string {
  return open ? "bg-wash text-ink" : "text-muted hover:bg-wash hover:text-ink";
}

/** Sidebar search. Same 32px height, padding, and radius as a field. */
export const searchShellClass =
  "flex h-8 w-full items-center gap-2 rounded-[8px] border border-line/70 bg-panel px-2.5 text-muted focus-within:border-accent/70 focus-within:ring-2 focus-within:ring-accent/20";

export const rowOnClass = "bg-select";
