import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { runSummaries, transcriptMark, type RunSummary } from "../lib/captain-member";
import { shareList } from "../lib/captain-share";
import { captainError, onCaptainTouched, serverCaptainTranscript } from "../lib/captain-store";
import type { ChatMessage } from "../lib/chat-types";
import * as api from "../lib/tauri";

export type MemberTranscript = {
  messages: ChatMessage[];
  instructions: string;
  model: string;
  createdAt: string;
  updatedAt: string;
};

type Load = { phase: "loading" } | { phase: "ready"; data: MemberTranscript } | { phase: "failed"; error: string };

const LOCAL_POLL_MS = 2000;
const REMOTE_POLL_MS = 5000;
const KEPT = 12;

/** Recent transcripts, so stepping between members does not flash. */
const kept = new Map<string, MemberTranscript>();

function keep(key: string, data: MemberTranscript) {
  kept.delete(key);
  kept.set(key, data);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
}

async function read(captainId: string, home: string, id: string, remote: boolean): Promise<MemberTranscript> {
  if (remote) {
    return { messages: await serverCaptainTranscript<ChatMessage>(captainId, home, id), instructions: "", model: "", createdAt: "", updatedAt: "" };
  }
  const row = await api.getConversation(home, id);
  return {
    messages: (row.messages ?? []) as ChatMessage[],
    instructions: row.instructions ?? "",
    model: row.model ?? "",
    createdAt: row.created_at ?? "",
    updatedAt: row.updated_at ?? "",
  };
}

/**
 * One member's transcript. Members save after every round without telling the
 * window, so a working member is read again on a timer.
 */
export function useCaptainMember({
  captainId,
  home,
  id,
  remote,
  working,
  hidden,
  signal,
}: {
  captainId: string;
  home: string;
  id: string;
  remote: boolean;
  working: boolean;
  /** The pane is closed. Polling waits. */
  hidden: boolean;
  /** Anything that means the transcript may have moved. */
  signal: string;
}) {
  const key = `${home}\0${id}`;
  const [load, setLoad] = useState<Load>(() => {
    const data = kept.get(key);
    return data ? { phase: "ready", data } : { phase: "loading" };
  });
  const refresh = useRef<() => void>(() => undefined);

  useEffect(() => {
    let gone = false;
    let busy = false;
    let again = false;
    const run = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const data = await read(captainId, home, id, remote);
          if (gone) return;
          const before = kept.get(key);
          const same =
            before && before.updatedAt === data.updatedAt && transcriptMark(before.messages) === transcriptMark(data.messages);
          const next = same ? before : data;
          keep(key, next);
          setLoad((now) => (now.phase === "ready" && now.data === next ? now : { phase: "ready", data: next }));
        } while (again);
      } catch (error) {
        if (!gone) setLoad((now) => (now.phase === "ready" ? now : { phase: "failed", error: captainError(error) }));
      } finally {
        busy = false;
      }
    };
    refresh.current = () => void run();
    const stop = onCaptainTouched((touched) => {
      if (touched === captainId) void run();
    });
    return () => {
      gone = true;
      stop();
    };
  }, [captainId, home, id, remote, key]);

  useEffect(() => {
    refresh.current();
  }, [captainId, home, id, remote, signal, working]);

  useEffect(() => {
    if (!working || hidden) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh.current();
    }, remote ? REMOTE_POLL_MS : LOCAL_POLL_MS);
    return () => window.clearInterval(timer);
  }, [working, hidden, remote]);

  const retry = useCallback(() => {
    setLoad({ phase: "loading" });
    refresh.current();
  }, []);
  return { load, retry };
}

export type MemberRuns = { runs: RunSummary[]; instructions: string };

type Shared = { data: MemberRuns | null; mark: string; signal: string | null; busy: boolean; again: string | null; readAt: number; listeners: Set<() => void> };
const shared = new Map<string, Shared>();
const SHARED_KEPT = 60;
const AT_ONCE = 3;
const line: (() => void)[] = [];
let loading = 0;

function enqueue(task: () => Promise<void>) {
  const go = () => {
    loading++;
    void task().finally(() => {
      loading--;
      line.shift()?.();
    });
  };
  if (loading < AT_ONCE) go();
  else line.push(go);
}

function sharedFor(key: string): Shared {
  let entry = shared.get(key);
  if (!entry) {
    entry = { data: null, mark: "", signal: null, busy: false, again: null, readAt: 0, listeners: new Set() };
    shared.set(key, entry);
    for (const [old, row] of shared) {
      if (shared.size <= SHARED_KEPT) break;
      if (old !== key && !row.listeners.size && !row.busy) shared.delete(old);
    }
  }
  return entry;
}

function loadShared(entry: Shared, captainId: string, home: string, id: string, remote: boolean, signal: string) {
  if (entry.busy) {
    if (entry.signal !== signal || signal.startsWith("live")) entry.again = signal;
    return;
  }
  entry.busy = true;
  entry.readAt = Date.now();
  entry.signal = signal;
  enqueue(async () => {
    try {
      const data = await read(captainId, home, id, remote);
      const mark = `${transcriptMark(data.messages)}:${data.updatedAt}`;
      if (mark !== entry.mark) {
        entry.mark = mark;
        entry.data = { runs: shareList(entry.data?.runs, runSummaries(data.messages, home)), instructions: data.instructions };
        for (const listener of entry.listeners) listener();
      }
    } catch {
      // The card still shows what the channel holds.
    } finally {
      entry.busy = false;
      const next = entry.again;
      entry.again = null;
      if (next !== null) loadShared(entry, captainId, home, id, remote, next);
    }
  });
}

const nearWatchers = new Map<Element, () => void>();
let nearWatch: IntersectionObserver | null = null;

/** Calls `then` once, when `el` comes near the screen. One observer serves every card. */
function whenNear(el: Element, then: () => void): () => void {
  nearWatch ??= new IntersectionObserver(
    (seen) => {
      for (const row of seen) {
        if (!row.isIntersecting) continue;
        const hit = nearWatchers.get(row.target);
        nearWatchers.delete(row.target);
        nearWatch?.unobserve(row.target);
        hit?.();
      }
    },
    { rootMargin: "600px 0px" },
  );
  nearWatchers.set(el, then);
  nearWatch.observe(el);
  return () => {
    if (nearWatchers.delete(el)) nearWatch?.unobserve(el);
  };
}

/**
 * Summaries of a member's runs for cards in the chat. Cards of one member share
 * a read. `enabled` waits until a card is near the screen; `near` waits for that
 * element without rendering the card again.
 */
export function useMemberRuns({
  captainId,
  home,
  id,
  remote,
  working,
  enabled,
  near,
  signal,
}: {
  near?: RefObject<Element | null>;
  captainId: string;
  home: string;
  id: string;
  remote: boolean;
  working: boolean;
  enabled: boolean;
  signal: string;
}): MemberRuns | null {
  const key = `${home}\0${id}`;
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = sharedFor(key);
      entry.listeners.add(listener);
      return () => void entry.listeners.delete(listener);
    },
    [key],
  );
  const data = useSyncExternalStore(subscribe, () => shared.get(key)?.data ?? null);
  const wanted = working ? `live:${signal}` : `done:${signal}`;
  const reached = useRef(false);
  useEffect(() => {
    if (!id || !home) return;
    if (!enabled && !working && !reached.current) {
      const el = near?.current;
      if (!el) return;
      return whenNear(el, () => {
        reached.current = true;
        const entry = sharedFor(key);
        if (entry.signal !== wanted) loadShared(entry, captainId, home, id, remote, wanted);
      });
    }
    if (near) reached.current = true;
    const entry = sharedFor(key);
    if (entry.signal !== wanted) loadShared(entry, captainId, home, id, remote, wanted);
    if (!working) return;
    const every = remote ? REMOTE_POLL_MS : LOCAL_POLL_MS + 500;
    const timer = window.setInterval(() => {
      // Several views follow one member. One read serves them all.
      if (!document.hidden && Date.now() - entry.readAt >= every * 0.8) loadShared(entry, captainId, home, id, remote, wanted);
    }, every);
    return () => window.clearInterval(timer);
  }, [key, captainId, home, id, remote, working, enabled, near, wanted]);
  return data;
}
