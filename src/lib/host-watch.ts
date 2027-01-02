/** Well inside the three minutes the backend keeps an unrenewed watch. */
export const HOST_WATCH_RENEW_MS = 60_000;
/** Readings arrive every two to three seconds while a stream is up. */
const FEED_FRESH_MS = 10_000;

type Send = (watcher: string, id: string, on: boolean) => Promise<unknown>;

let counter = 0;

/** Hold a live watch on each server until the returned function runs. */
export function holdHostWatch(
  ids: readonly string[],
  send: Send,
  timers: { set: (fn: () => void, ms: number) => number; clear: (timer: number) => void } = {
    set: (fn, ms) => window.setInterval(fn, ms),
    clear: (timer) => window.clearInterval(timer),
  },
): () => void {
  if (!ids.length) return () => undefined;
  const prefix = `${Date.now().toString(36)}-${++counter}`;
  // In order, so a late renewal cannot outlive the release.
  let queue: Promise<unknown> = Promise.resolve();
  const tell = (on: boolean) => {
    queue = queue.then(() =>
      Promise.all(ids.map((id) => send(`${prefix}:${id}`, id, on).catch(() => undefined))),
    );
  };
  tell(true);
  const timer = timers.set(() => tell(true), HOST_WATCH_RENEW_MS);
  return () => {
    timers.clear(timer);
    tell(false);
  };
}

/** Which servers are covered by a change stream, so their history need not be polled. */
export function createFeedTracker() {
  const feeds = new Map<string, { feed: number; at: number }>();
  return {
    /** Note one push. True when the stream restarted and history may have a gap. */
    heard(id: string, feed: number | null | undefined, now: number): boolean {
      if (feed == null) {
        feeds.delete(id);
        return false;
      }
      const before = feeds.get(id);
      feeds.set(id, { feed, at: now });
      return before != null && before.feed !== feed;
    },
    /** Older servers never report a stream, so they keep being polled. */
    covered(id: string, now: number): boolean {
      const seen = feeds.get(id);
      return seen != null && now - seen.at < FEED_FRESH_MS;
    },
    forget(id: string) {
      feeds.delete(id);
    },
    clear() {
      feeds.clear();
    },
  };
}
