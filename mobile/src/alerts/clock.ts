// Timers that keep firing in the background. React Native may pause its own there,
// so while the app is away a native tick drives them too.

export type Timer = { cancel(): void };
export type After = (ms: number, fn: () => void) => Timer;

export const after: After = (ms, fn) => {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
};

export const sleep = (ms: number, wait: After = after) => new Promise<void>((r) => void wait(ms, r));

type Entry = { due: number; every: number; fn: (...a: any[]) => void; args: any[]; inner: any; pumped: boolean };
type Globals = { setTimeout: any; clearTimeout: any; setInterval: any; clearInterval: any };

/**
 * Wraps the global timers so `pump` can fire whatever is overdue. Each timer
 * fires once, from whichever clock gets there first. Handles stay the original ones.
 */
export function installClock(g: Globals = globalThis as any, now: () => number = Date.now) {
  const { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci } = g;
  const held = new Map<any, Entry>();

  const fire = (h: any, pumped: boolean) => {
    const e = held.get(h);
    if (!e) return;
    if (e.every) {
      e.due = now() + e.every;
      e.pumped = pumped;
    } else {
      held.delete(h);
      ct(e.inner);
    }
    e.fn(...e.args);
  };
  const add = (fn: any, ms: any, args: any[], repeat: boolean) => {
    const wait = Math.max(0, Number(ms) || 0);
    if (typeof fn !== "function" || (!repeat && wait === 0)) return (repeat ? si : st)(fn, ms, ...args);
    const e: Entry = { due: now() + wait, every: repeat ? Math.max(wait, 16) : 0, fn, args, inner: null, pumped: false };
    e.inner = (repeat ? si : st)(() => {
      // `pump` may have run this round already.
      if (e.pumped && now() < e.due - e.every / 2) return;
      fire(e.inner, false);
    }, ms);
    held.set(e.inner, e);
    return e.inner;
  };
  const clear = (h: any) => {
    held.delete(h);
    ct(h);
  };
  g.setTimeout = (fn: any, ms?: any, ...args: any[]) => add(fn, ms, args, false);
  g.setInterval = (fn: any, ms?: any, ...args: any[]) => add(fn, ms, args, true);
  g.clearTimeout = clear;
  g.clearInterval = (h: any) => {
    held.delete(h);
    ci(h);
  };

  return {
    /** Fires every timer that is due. */
    pump() {
      const t = now();
      const due = [...held].filter(([, e]) => e.due <= t).sort((a, b) => a[1].due - b[1].due);
      for (const [h] of due) {
        try {
          fire(h, true);
        } catch (err) {
          st(() => {
            throw err;
          }, 0);
        }
      }
    },
    get size() {
      return held.size;
    },
    remove() {
      Object.assign(g, { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci });
    },
  };
}
