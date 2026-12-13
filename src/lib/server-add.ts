export type SavedServer = { id: string; host: string; port: number };

/** The row for the address being added. The server already open in the list is not it. */
export function serverForAdd<T extends SavedServer>(saved: T[], address: string, port: number): T | null {
  const host = address.trim().toLowerCase();
  return saved.find((row) => row.host.toLowerCase() === host && row.port === port) ?? null;
}

/**
 * The first list load may select a saved server. That must not replace a server
 * chosen while adding, and a late list must not put the old row back.
 */
export function selectedAfterReload(step: string, current: string | null, rows: { id: string }[]): string | null {
  if (step !== "list") return current;
  if (current && rows.some((row) => row.id === current)) return current;
  return rows[0]?.id ?? null;
}
