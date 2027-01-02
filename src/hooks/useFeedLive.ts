import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { CaptainApproval, LiveCaptainMember } from "../lib/captain-settings";
import { keepSame } from "../lib/keep-same";

/** What changes while the team works. Kept apart, so settled rows skip those updates. */
export type FeedLive = {
  /** The captain is mid-turn. */
  busy: boolean;
  live: LiveCaptainMember[];
  approvals: CaptainApproval[];
  shell: { chatId: string; command: string } | null;
  /** Changes per member whenever that member's cards moved. */
  signals: Map<string, string>;
  memberNamed: (name: string) => string;
  /** Feed key of the card holding this member's latest work. */
  cardOf: (id: string) => string;
};

export type FeedLiveStore = { read: () => FeedLive; subscribe: (listener: () => void) => () => void };

type Inner = FeedLiveStore & { value: FeedLive; listeners: Set<() => void> };

export const FeedLiveCtx = createContext<FeedLiveStore | null>(null);

/** Holds the live feed for the rows below. Its identity never changes. */
export function useFeedLiveStore(value: FeedLive): FeedLiveStore {
  const ref = useRef<Inner | null>(null);
  if (!ref.current) {
    const listeners = new Set<() => void>();
    const store: Inner = {
      value,
      listeners,
      read: () => store.value,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    ref.current = store;
  }
  const store = ref.current;
  store.value = value;
  useLayoutEffect(() => {
    for (const listener of store.listeners) listener();
  }, [store, value]);
  return store;
}

/** Part of the live feed. The caller renders only when that part changes. */
export function useFeedLiveSelect<T>(select: (feed: FeedLive) => T, keep: (prev: T, next: T) => T = keepSame): T {
  const store = useContext(FeedLiveCtx);
  if (!store) throw new Error("useFeedLive needs a captain feed");
  const held = useRef<{ from: FeedLive; select: (feed: FeedLive) => T; value: T } | null>(null);
  const read = () => {
    const from = store.read();
    const was = held.current;
    if (was && was.from === from && was.select === select) return was.value;
    const next = select(from);
    const value = was ? keep(was.value, next) : next;
    held.current = { from, select, value };
    return value;
  };
  return useSyncExternalStore(store.subscribe, read, read);
}

const whole = (feed: FeedLive) => feed;
const latest = <T,>(_: T, next: T) => next;

export function useFeedLive(): FeedLive {
  return useFeedLiveSelect(whole, latest);
}
