/** A stats pass already ran this recently should not start another numstat immediately. */
export const GIT_STATUS_STATS_COALESCE_MS = 1500;

/** Name-only status while the git tab is closed. The file tree may lag a little. */
export const GIT_STATUS_NAMES_MS = 30_000;

type CountedChange = { path: string; status: string; staged: boolean; additions: number; deletions: number };

/**
 * A pass without line counts reports zero for every file. While the trailing
 * pass is pending, known files keep the counts already shown.
 */
export function keepLineCounts<T extends CountedChange>(prev: readonly T[], next: T[]): T[] {
  if (!prev.length || !next.length) return next;
  const known = new Map(prev.map((row) => [`${row.staged ? 1 : 0}${row.path}`, row]));
  return next.map((row) => {
    if (row.additions || row.deletions) return row;
    const held = known.get(`${row.staged ? 1 : 0}${row.path}`);
    if (!held || held.status !== row.status || !(held.additions || held.deletions)) return row;
    return { ...row, additions: held.additions, deletions: held.deletions };
  });
}

export type GitStatusRefresh =
  | { run: true; stats: boolean }
  | { run: false; stats: false; delayMs: number };

/** True only on the refresh where the active tab becomes git. */
export function switchedOntoGitTab(
  prevKind: string | null | undefined,
  activeKind: string | null | undefined,
): boolean {
  return activeKind === "git" && prevKind !== "git";
}

/**
 * Line counts (`stats`) are only for the git pane. The file tree needs paths.
 * A burst of edits while git is open coalesces into one trailing stats refresh.
 * A non-stats status still runs so the file list stays current.
 * Switching onto the git tab always loads line counts, even inside the window.
 */
export function planGitStatusRefresh(input: {
  /** Kind of the tab the user is looking at. A closed git tab does not count. */
  activeKind: string | null | undefined;
  /** When the last stats pass started. Null if none has. */
  lastStatsAt: number | null;
  /** When names were last fetched while the git tab was closed. */
  lastNamesAt?: number | null;
  now: number;
  /** The active tab just became git. */
  switchedToGit?: boolean;
  windowMs?: number;
}): GitStatusRefresh {
  const windowMs = input.windowMs ?? GIT_STATUS_STATS_COALESCE_MS;
  if (input.activeKind !== "git") {
    const namesMs = GIT_STATUS_NAMES_MS;
    const last = input.lastNamesAt;
    if (last != null && input.now - last < namesMs) {
      return { run: false, stats: false, delayMs: Math.max(0, namesMs - (input.now - last)) };
    }
    return { run: true, stats: false };
  }
  if (input.switchedToGit || input.lastStatsAt == null) return { run: true, stats: true };
  const elapsed = input.now - input.lastStatsAt;
  if (elapsed >= windowMs) return { run: true, stats: true };
  return { run: false, stats: false, delayMs: Math.max(0, windowMs - elapsed) };
}
