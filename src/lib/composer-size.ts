/** True when a zero-height measure is required. Growth can use scrollHeight as-is. */
export function shouldRemeasureComposer(prevLen: number, nextLen: number, widthChanged: boolean): boolean {
  return widthChanged || nextLen < prevLen;
}

export function textareaFitHeight(input: {
  value: string;
  scrollHeight: number;
  lineHeight: number;
  paddingY: number;
  max: number;
  /** New-chat field. Empty stays this tall instead of collapsing to one line. */
  min?: number;
}): number {
  const empty = input.lineHeight + input.paddingY;
  const floor = Math.max(empty, input.min ?? 0);
  const raw = input.value === "" ? floor : Math.max(floor, input.scrollHeight);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.min(raw, input.max);
}
