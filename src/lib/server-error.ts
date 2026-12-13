/** Where a failed server check may print on the shared dialog error line. */
export function statusErrorOnDialog(
  step: "list" | "detail" | "connect" | "trust" | "install" | "keys",
  selectedId: string | null,
  failedId: string,
): boolean {
  return step === "detail" && selectedId === failedId;
}
