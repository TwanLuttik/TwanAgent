const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The first background check waits this long after launch. */
export const STORAGE_START_DELAY_MS = 3 * MINUTE;
/** Time between background checks. */
export const STORAGE_CHECK_EVERY_MS = 6 * HOUR;
/** A size this old is measured again even when nothing happened in the project. */
export const STORAGE_MAX_AGE_MS = 7 * 24 * HOUR;
/** Activity alone does not rescan a project measured more recently than this. */
export const STORAGE_ACTIVE_GAP_MS = HOUR;
/** Rest between two background scans. */
export const STORAGE_PAUSE_MS = 5_000;

export type ScanAge = {
  /** When it was measured. 0 in old data that was expired. */
  at: number;
  bytes: number | null;
  stale?: boolean;
};

export type DueReason = "missing" | "changed" | "active" | "old";

/** Why a project's size should be measured now, or null when the saved one will do. */
export function dueReason(
  row: ScanAge | undefined,
  { now, activeAt = 0, outdated = false }: { now: number; activeAt?: number; outdated?: boolean },
): DueReason | null {
  if (!row) return "missing";
  if (row.stale || !row.at || outdated) return "changed";
  const age = now - row.at;
  if (age < 0 || age >= STORAGE_MAX_AGE_MS) return "old";
  // A folder that could not be measured is tried again at the next check, not on every launch.
  if (row.bytes == null) return age >= STORAGE_CHECK_EVERY_MS ? "missing" : null;
  if (activeAt > row.at && age >= STORAGE_ACTIVE_GAP_MS) return "active";
  return null;
}

/** Latest `updated_at` among chats, in milliseconds. */
export function lastActivity(chats: readonly { updated_at?: string | null }[] | undefined): number {
  let latest = 0;
  for (const chat of chats ?? []) latest = Math.max(latest, Date.parse(chat.updated_at ?? "") || 0);
  return latest;
}

type Timers = {
  set: (run: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
};

const realTimers: Timers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** Runs `check` well after launch and then every few hours. Returns a stop function. */
export function startStorageSchedule(check: (stopped: () => boolean) => Promise<void>, timers: Timers = realTimers) {
  let stopped = false;
  let timer: unknown;
  const tick = async () => {
    try {
      await check(() => stopped);
    } catch {
      // The next check tries again.
    }
    if (!stopped) timer = timers.set(() => void tick(), STORAGE_CHECK_EVERY_MS);
  };
  timer = timers.set(() => void tick(), STORAGE_START_DELAY_MS);
  return () => {
    stopped = true;
    timers.clear(timer);
  };
}
