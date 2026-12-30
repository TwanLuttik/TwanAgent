import type { ChatUsage } from "./context.ts";
import type { RunningTurn } from "./turn.ts";
import { createStepClocks } from "./turn-step.ts";

export type TurnMap = Record<string, RunningTurn>;
export type UsageMap = Record<string, ChatUsage>;
type Update<T> = T | ((prev: T) => T);

/** The two fields `useSyncExternalStore` needs. */
function createCell<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  // Maps handed out here. A sample map on the Components screen is not one of them.
  const owned = new WeakSet<object>();
  const own = (next: T) => {
    if (next && typeof next === "object") owned.add(next);
  };
  own(value);
  return {
    get: () => value,
    owns: (other: unknown) => Boolean(other) && typeof other === "object" && owned.has(other as object),
    set(update: Update<T>) {
      const next = typeof update === "function" ? (update as (prev: T) => T)(value) : update;
      if (Object.is(next, value)) return;
      value = next;
      own(next);
      listeners.forEach((cb) => cb());
    },
    subscribe(cb: () => void) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

/**
 * Running turns with their latest activity. Activity changes several times per
 * tool call in every chat, so it lives here and not in MainView state.
 */
export const liveTurns = createCell<TurnMap>({});

/** True when two maps differ only in what each turn is doing. */
export function sameTurnShape(a: Readonly<TurnMap>, b: Readonly<TurnMap>): boolean {
  if (a === b) return true;
  const ids = Object.keys(a);
  if (ids.length !== Object.keys(b).length) return false;
  for (const id of ids) {
    const left = a[id];
    const right = b[id];
    if (!right) return false;
    if (left === right) continue;
    if (
      left.startedAt !== right.startedAt ||
      (left.model ?? "") !== (right.model ?? "") ||
      left.todo?.done !== right.todo?.done ||
      left.todo?.total !== right.todo?.total
    ) {
      return false;
    }
  }
  return true;
}

const stepClocks = createStepClocks();

/** When the current step of a live turn began. 0 when that turn is not tracked here. */
export function turnStepNow(map: Readonly<TurnMap> | undefined, id: string): number {
  return map?.[id] && liveTurns.owns(map) ? stepClocks.get(id) : 0;
}

/** Apply an update. Returns the new map when it changed in more than activity. */
export function updateLiveTurns(update: Update<TurnMap>): TurnMap | null {
  const before = liveTurns.get();
  liveTurns.set(update);
  const after = liveTurns.get();
  if (before !== after) stepClocks.note(after, Date.now());
  const changed = !sameTurnShape(before, after);
  if (before !== after) paceSidebar(changed);
  return changed ? after : null;
}

/**
 * The backend sends a tool event and its status back to back, and quick tools
 * follow within milliseconds. Sidebar labels gather those and then move
 * together, no faster than one label swap takes. One timer serves every row.
 */
export const SIDEBAR_GATHER_MS = 50;
export const SIDEBAR_PACE_MS = 250;
export const sidebarTurns = createCell<TurnMap>({});
let paceTimer: ReturnType<typeof setTimeout> | undefined;
let pacedAt = -Infinity;

function publishSidebar(): void {
  clearTimeout(paceTimer);
  paceTimer = undefined;
  pacedAt = Date.now();
  sidebarTurns.set(liveTurns.get());
}

function paceSidebar(now: boolean): void {
  if (now) return publishSidebar();
  if (paceTimer !== undefined) return;
  const wait = Math.min(SIDEBAR_PACE_MS, Math.max(SIDEBAR_GATHER_MS, pacedAt + SIDEBAR_PACE_MS - Date.now()));
  paceTimer = setTimeout(publishSidebar, wait);
}

/** Latest activity of one turn in `map`. `sidebar` reads the paced labels. */
export function turnActivityNow(
  map: Readonly<TurnMap> | undefined,
  id: string,
  sidebar = false,
): RunningTurn["activity"] | undefined {
  const held = map?.[id];
  if (!held || !liveTurns.owns(map)) return held?.activity;
  const now = (sidebar ? sidebarTurns : liveTurns).get()[id];
  return now ? now.activity : held.activity;
}

/** Context usage per chat. Each tool round updates it, and only the reader showing that chat renders. */
export const liveUsage = createCell<UsageMap>({});

/** Run at once, then at most once per interval, with one trailing run for whatever came in between. */
export function throttle(ms: number, fire: () => void): () => void {
  let last = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    last = Date.now();
    fire();
  };
  return () => {
    if (timer !== undefined) return;
    const wait = last + ms - Date.now();
    if (wait <= 0) run();
    else timer = setTimeout(run, Math.min(wait, ms));
  };
}

/** Every tool round asks for fresh spend and allowance. In parallel chats that was a burst of provider requests. */
export const USAGE_REFRESH_MS = 15_000;
export const usageTick = createCell(0);
export const bumpUsageTick = throttle(USAGE_REFRESH_MS, () => usageTick.set((n) => n + 1));
