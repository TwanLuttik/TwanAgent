import { useSyncExternalStore } from "react";
import type { ConversationActivity, LiveToolRow } from "./core.ts";

/**
 * The visible chat's live tail. Tokens update this store instead of React
 * state on MainView, so the composer, sidebar, and file tree do not render
 * per token. Background chats stay in `liveByChatRef`.
 */
export type LiveStream = {
  streamText: string;
  streamReasoning: string;
  liveTools: LiveToolRow[];
  runningActivity: ConversationActivity | null;
};

export const EMPTY_LIVE_STREAM: LiveStream = {
  streamText: "",
  streamReasoning: "",
  liveTools: [],
  runningActivity: null,
};

let snapshot: LiveStream = EMPTY_LIVE_STREAM;
let empty = true;
const listeners = new Set<() => void>();

/** A second conversation shown beside the focused one. It has its own listeners. */
let secondarySnapshot: LiveStream = EMPTY_LIVE_STREAM;
let secondaryEmpty = true;
const secondaryListeners = new Set<() => void>();

/**
 * Tokens arrive faster than a frame. Paint listeners once per frame so the
 * transcript and the scroll follow do not run on the main thread for each one.
 * Tests have no animation frame, so they still hear the change immediately.
 */
function notifySoon(listeners: Set<() => void>, pending: { current: number }): void {
  if (typeof requestAnimationFrame !== "function") {
    listeners.forEach((cb) => cb());
    return;
  }
  if (pending.current) return;
  pending.current = requestAnimationFrame(() => {
    pending.current = 0;
    listeners.forEach((cb) => cb());
  });
}

const foregroundPending = { current: 0 };
const secondaryPending = { current: 0 };

export function getLiveStream(): LiveStream {
  return snapshot;
}

export function liveStreamEmpty(stream: LiveStream = snapshot): boolean {
  return stream.streamText.length === 0 && stream.streamReasoning.length === 0;
}

/** Cached boolean. Same reference across tokens, so a selector subscription does not re-render. */
export function getLiveStreamEmpty(): boolean {
  return empty;
}

export function subscribeLiveStream(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function sameLiveTools(a: LiveToolRow[], b: LiveToolRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (
      left.label !== right.label ||
      left.change !== right.change ||
      left.detail !== right.detail ||
      left.callId !== right.callId
    ) {
      return false;
    }
  }
  return true;
}

function sameActivity(
  a: ConversationActivity | null,
  b: ConversationActivity | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "editing" && b.kind === "editing") return a.path === b.path;
  if (a.kind === "tool" && b.kind === "tool") return a.label === b.label;
  return a.kind === "thinking";
}

/** Replace the foreground stream. Same values keep the snapshot reference and skip listeners. */
export function setLiveStream(
  patch: Partial<LiveStream> | ((prev: LiveStream) => Partial<LiveStream> | LiveStream),
): void {
  const prev = snapshot;
  const nextPatch = typeof patch === "function" ? patch(prev) : patch;
  const next: LiveStream = {
    streamText: nextPatch.streamText ?? prev.streamText,
    streamReasoning: nextPatch.streamReasoning ?? prev.streamReasoning,
    liveTools: nextPatch.liveTools ?? prev.liveTools,
    runningActivity:
      nextPatch.runningActivity === undefined ? prev.runningActivity : nextPatch.runningActivity,
  };
  if (
    next.streamText === prev.streamText &&
    next.streamReasoning === prev.streamReasoning &&
    sameLiveTools(next.liveTools, prev.liveTools) &&
    sameActivity(next.runningActivity, prev.runningActivity)
  ) {
    return;
  }
  snapshot = next;
  empty = next.streamText.length === 0 && next.streamReasoning.length === 0;
  notifySoon(listeners, foregroundPending);
}

export function clearLiveStream(): void {
  setLiveStream(EMPTY_LIVE_STREAM);
}

export function getSecondaryLiveStream(): LiveStream {
  return secondarySnapshot;
}

export function getSecondaryLiveStreamEmpty(): boolean {
  return secondaryEmpty;
}

export function subscribeSecondaryLiveStream(cb: () => void): () => void {
  secondaryListeners.add(cb);
  return () => secondaryListeners.delete(cb);
}

/** Replace the split pane's stream. Same values keep the snapshot and skip listeners. */
export function setSecondaryLiveStream(
  patch: Partial<LiveStream> | ((prev: LiveStream) => Partial<LiveStream> | LiveStream),
): void {
  const prev = secondarySnapshot;
  const nextPatch = typeof patch === "function" ? patch(prev) : patch;
  const next: LiveStream = {
    streamText: nextPatch.streamText ?? prev.streamText,
    streamReasoning: nextPatch.streamReasoning ?? prev.streamReasoning,
    liveTools: nextPatch.liveTools ?? prev.liveTools,
    runningActivity:
      nextPatch.runningActivity === undefined ? prev.runningActivity : nextPatch.runningActivity,
  };
  if (
    next.streamText === prev.streamText &&
    next.streamReasoning === prev.streamReasoning &&
    sameLiveTools(next.liveTools, prev.liveTools) &&
    sameActivity(next.runningActivity, prev.runningActivity)
  ) {
    return;
  }
  secondarySnapshot = next;
  secondaryEmpty = next.streamText.length === 0 && next.streamReasoning.length === 0;
  notifySoon(secondaryListeners, secondaryPending);
}

export function clearSecondaryLiveStream(): void {
  setSecondaryLiveStream(EMPTY_LIVE_STREAM);
}

export function resetLiveStreamForTests(): void {
  if (typeof cancelAnimationFrame === "function") {
    if (foregroundPending.current) cancelAnimationFrame(foregroundPending.current);
    if (secondaryPending.current) cancelAnimationFrame(secondaryPending.current);
  }
  foregroundPending.current = 0;
  secondaryPending.current = 0;
  snapshot = EMPTY_LIVE_STREAM;
  empty = true;
  listeners.clear();
  secondarySnapshot = EMPTY_LIVE_STREAM;
  secondaryEmpty = true;
  secondaryListeners.clear();
}

/**
 * A live line moves once per pace instead of once per frame. The first change
 * after a pause shows at once. `urgent` changes never wait.
 */
const THOUGHT_PACE_MS = 50;
const REPLY_PACE_MS = 60;

function paced(
  subscribe: (cb: () => void) => () => void,
  ms: number,
  urgent: () => boolean = () => false,
): (cb: () => void) => () => void {
  return (cb) => {
    let last = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = () => {
      clearTimeout(timer);
      timer = undefined;
      last = Date.now();
      cb();
    };
    const stop = subscribe(() => {
      if (typeof requestAnimationFrame !== "function" || urgent()) return fire();
      const wait = last + ms - Date.now();
      if (wait <= 0 || wait > ms) return fire();
      timer ??= setTimeout(fire, wait);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  };
}

/**
 * One stream seen two ways. `layout` changes only when rows of the transcript
 * can change. A growing thought moves only `thought`, which the row showing it reads.
 */
function liveChannel(get: () => LiveStream, subscribe: (cb: () => void) => () => void) {
  let seen: LiveStream | null = null;
  let layout = EMPTY_LIVE_STREAM;
  const thought: ThoughtSource = { get: () => get().streamReasoning, subscribe: paced(subscribe, THOUGHT_PACE_MS) };
  let heard = EMPTY_LIVE_STREAM;
  const channel = {
    thought,
    subscribe: paced(subscribe, REPLY_PACE_MS, () => {
      const now = get();
      const onlyGrew = heard.streamText !== "" && now.streamText.startsWith(heard.streamText) &&
        Boolean(now.streamReasoning) === Boolean(heard.streamReasoning) &&
        sameLiveTools(heard.liveTools, now.liveTools) && sameActivity(heard.runningActivity, now.runningActivity);
      if (!onlyGrew) heard = now;
      return !onlyGrew;
    }),
    getWriting: () => get().streamText.trim() !== "",
    getActivity: () => get().runningActivity,
    getLayout(): LiveStream {
      const now = get();
      if (now === seen) return layout;
      seen = now;
      const liveTools = sameLiveTools(layout.liveTools, now.liveTools) ? layout.liveTools : now.liveTools;
      if (
        layout.streamText !== now.streamText ||
        layout.streamReasoning !== (now.streamReasoning ? "…" : "") ||
        liveTools !== layout.liveTools ||
        !sameActivity(layout.runningActivity, now.runningActivity)
      ) {
        layout = { ...now, liveTools, streamReasoning: now.streamReasoning ? "…" : "" };
      }
      return layout;
    },
  };
  return channel;
}

/** The text of a thought that is still arriving. */
export type ThoughtSource = { get: () => string; subscribe: (cb: () => void) => () => void };

export const LIVE_CHANNEL = liveChannel(getLiveStream, subscribeLiveStream);
export const SECONDARY_LIVE_CHANNEL = liveChannel(getSecondaryLiveStream, subscribeSecondaryLiveStream);

/** The stream without thought updates. `streamReasoning` here only says whether a thought exists. */
export function useLiveLayout(channel: typeof LIVE_CHANNEL): LiveStream {
  return useSyncExternalStore(channel.subscribe, channel.getLayout, channel.getLayout);
}

/** Whether a reply is arriving. Growing text does not render the caller. */
export function useLiveWriting(channel: typeof LIVE_CHANNEL): boolean {
  return useSyncExternalStore(channel.subscribe, channel.getWriting, channel.getWriting);
}

export function useLiveActivity(channel: typeof LIVE_CHANNEL): ConversationActivity | null {
  return useSyncExternalStore(channel.subscribe, channel.getActivity, channel.getActivity);
}

export function useLiveStream(): LiveStream {
  return useSyncExternalStore(subscribeLiveStream, getLiveStream, getLiveStream);
}

/**
 * True only when both live strings are empty. `useSyncExternalStore` compares
 * with Object.is, so this flips on the first token and again when the stream
 * clears, not on every token.
 */
export function useLiveStreamEmpty(): boolean {
  return useSyncExternalStore(subscribeLiveStream, getLiveStreamEmpty, getLiveStreamEmpty);
}

export function useSecondaryLiveStream(): LiveStream {
  return useSyncExternalStore(subscribeSecondaryLiveStream, getSecondaryLiveStream, getSecondaryLiveStream);
}

export function useSecondaryLiveStreamEmpty(): boolean {
  return useSyncExternalStore(
    subscribeSecondaryLiveStream,
    getSecondaryLiveStreamEmpty,
    getSecondaryLiveStreamEmpty,
  );
}
