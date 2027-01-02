import { captainRecord, refreshCaptains } from "../../lib/captain-store";
import { backfillFinishedAt, type ChatMessage } from "../../lib/core";
import { hostedCaptainTranscript, isHostedCaptain } from "../../lib/hosted-captain";
import { acceptHostedFrame, appendHostedThought, cutHostedTail, hostedFollowSignal, hostedRejoinView, hostedRunningStartedAt, hostedStatusIsTool, hostedTurnStopped, hostedTurnWasReplaced, type HostedTailFrame } from "../../lib/hosted";
import { endTurnClock, rememberTurnClock, setTurnClock } from "../../lib/turn-clock";
import { commitPartialReply, mergeHostedTranscript, messagesShowStream, patchRunningTurn } from "../../lib/turn";
import { isStreamed, isSynced, noteStreamHome, serverTranscript, streamDriver, type HostedTurnInfo } from "../../lib/hosted-stream";
import { projectKey } from "../../lib/project-rows";
import * as api from "../../lib/tauri";
import type { LibraryScope } from "./scope";

type StreamWatch = { ws: string; streamId: string; ready: Promise<boolean>; stop: () => void };
const streamWatches = new Map<string, StreamWatch>();

function dropStreamWatch(key: string) {
  const watch = streamWatches.get(key);
  if (!watch) return;
  streamWatches.delete(key);
  watch.stop();
}

/** Ask the server which turns run in this project. False means an older server. */
function streamWatch(ws: string): Promise<boolean> {
  const key = projectKey(ws);
  const open = streamWatches.get(key);
  if (open) return open.ready;
  const streamId = crypto.randomUUID();
  let unlisten: (() => void) | undefined;
  let gone = false;
  const join = (info: HostedTurnInfo | undefined) => {
    if (!gone && info) streamDriver()?.join(ws, info);
  };
  const watch: StreamWatch = {
    ws,
    streamId,
    ready: Promise.resolve(false),
    stop: () => {
      gone = true;
      unlisten?.();
      void api.hostedStream("detach", streamId).catch(() => undefined);
    },
  };
  const attempt = async (): Promise<boolean> => {
    unlisten = await api.onHostedStream(streamId, (frame) => {
      if (gone) return;
      if (frame.kind === "started") join(frame.info);
      else if (frame.kind === "ended") streamDriver()?.refresh(ws, frame.conversation_id);
      else if (frame.kind === "online") refreshOpen?.(ws);
    });
    for (let tries = 0; !gone; tries++) {
      try {
        const reply = await api.hostedStream("watch", streamId, ws);
        if (gone) {
          void api.hostedStream("detach", streamId).catch(() => undefined);
          return true;
        }
        noteStreamHome(ws, reply.supported);
        if (!reply.supported) {
          unlisten();
          return false;
        }
        for (const info of reply.turns ?? []) join(info);
        return true;
      } catch (error) {
        if (/not on a server|Pair this server|not found/.test(String(error))) {
          unlisten();
          if (streamWatches.get(key) === watch) streamWatches.delete(key);
          return false;
        }
        // The link is still coming up. Keep trying while this project is open.
        await new Promise((r) => window.setTimeout(r, Math.min(15000, 1000 * 2 ** Math.min(tries, 4))));
      }
    }
    return true;
  };
  watch.ready = attempt().catch(() => false);
  streamWatches.set(key, watch);
  return watch.ready;
}

let refreshOpen: ((ws: string) => void) | null = null;

export function bindHosted(scope: LibraryScope) {
  const {
    runningIdRef,
    turnsRef,
    liveByChatRef,
    conversationsRef,
    setMessages,
    setRunningId,
    setRunningTurns,
    setBusy,
    setStreamText,
    setStreamReasoning,
    setRunningActivity,
    setTurnStartedAt,
    hostedWatchesRef,
    rejoinedHostedRef,
    hostedHoldRef,
    hostedCatchRef,
    hostedCreatedRef,
    stopAllHostedRef,
    shownMessages,
    shownId,
  } = scope;

  function clearHostedCatch(id: string) {
    const box = hostedCatchRef.current.get(id);
    if (!box) return;
    window.clearTimeout(box.timer);
    hostedCatchRef.current.delete(id);
  }

  function stopHostedWatch(id: string) {
    clearHostedCatch(id);
    const row = hostedWatchesRef.current.get(id);
    if (!row) return;
    hostedWatchesRef.current.delete(id);
    row.stop();
    void api.hostedUnfollow(row.streamId);
  }

  refreshOpen = (ws) => {
    const id = scope.activeIdRef.current;
    if (id) streamDriver()?.refresh(ws, id);
  };

  function stopHostedFollow() {
    for (const key of [...streamWatches.keys()]) dropStreamWatch(key);
    for (const id of [...hostedWatchesRef.current.keys()]) stopHostedWatch(id);
  }
  stopAllHostedRef.current = stopHostedFollow;

  /** A cloud turn this window did not start. Stop has to reach the server, and the badge has to clear when it ends. */
  function claimHostedRun(id: string, reported = 0) {
    if (!id || hostedHoldRef.current.has(id)) return;
    const rejoined = rejoinedHostedRef.current.has(id);
    if (!turnsRef.current.has(id)) {
      const ac = new AbortController();
      rejoinedHostedRef.current.add(id);
      ac.signal.addEventListener("abort", () => {
        if (turnsRef.current.get(id) === ac) turnsRef.current.delete(id);
        rejoinedHostedRef.current.delete(id);
        // A new prompt aborted this follow. The server stops the old turn itself.
        if (hostedTurnWasReplaced(id)) return;
        cutHostedTail(id);
        hostedHoldRef.current.add(id);
        void api.hostedCancel(id);
      });
      turnsRef.current.set(id, ac);
      setBusy(true);
    } else if (!rejoined) {
      return;
    }
    const saved = shownMessages.current.get(id) ?? [];
    const createdAt =
      hostedCreatedRef.current.get(id) ||
      conversationsRef.current.find((row) => row.id === id)?.created_at ||
      "";
    const userCount = saved.reduce((count, row) => count + (row.role === "user" ? 1 : 0), 0);
    const stamp = hostedRunningStartedAt({
      reported,
      remembered: rememberTurnClock(id, 0),
      createdAt,
      userCount,
      now: Date.now(),
    });
    const chosen = stamp > 0 ? setTurnClock(id, stamp) : 0;
    setRunningTurns((prev) => patchRunningTurn(prev, id, chosen > 0 ? { startedAt: chosen } : {}));
    if (shownId.current === id && runningIdRef.current !== id) {
      setRunningId(id);
      runningIdRef.current = id;
    }
    if (shownId.current === id && chosen > 0) setTurnStartedAt(chosen);
  }

  /** The saved transcript arrived. Fold the replay against it and keep the original start. */
  function noteHostedTranscript(id: string, messages: ChatMessage[], createdAt?: string) {
    if (!id) return;
    if (createdAt) hostedCreatedRef.current.set(id, createdAt);
    const prev = shownMessages.current.get(id) ?? [];
    const live = liveByChatRef.current.get(id);
    if (isStreamed(id)) return;
    if (isSynced(id) && !turnsRef.current.has(id) && !live && messages.length) {
      shownMessages.current.set(id, serverTranscript(prev, messages));
      return;
    }
    if (isHostedCaptain(conversationsRef.current.find((row) => row.id === id)?.kind, Boolean(captainRecord(id)), prev, messages)) {
      const kept = hostedCaptainTranscript(prev, messages);
      if (kept.length) shownMessages.current.set(id, kept);
      if (live && messages.length) liveByChatRef.current.set(id, { ...live, messages: hostedCaptainTranscript(live.messages, messages) });
      settleHostedCatchUp(id);
      return;
    }
    if (messages.length && messages.length >= prev.length) shownMessages.current.set(id, messages);
    if (live && messages.length && live.messages.length < messages.length) {
      liveByChatRef.current.set(id, { ...live, messages });
    }
    settleHostedCatchUp(id);
  }

  function settleHostedCatchUp(id: string) {
    const box = hostedCatchRef.current.get(id);
    if (!box?.frames.length) return;
    const saved = shownMessages.current.get(id) ?? [];
    const view = hostedRejoinView(saved, box.frames);
    if (!view.running) return;
    claimHostedRun(id, view.startedAt);
    const live = liveByChatRef.current.get(id);
    const liveText = live?.streamText ?? "";
    const applied = box.applied;
    const continued = box.painted;
    // Tokens that arrived after the snapshot stay. The snapshot itself does not.
    const extra = continued && liveText.startsWith(applied) ? liveText.slice(applied.length) : "";
    const streamText = view.streamText + extra;
    const activity =
      continued && extra && live?.activity
        ? live.activity
        : view.status
          ? { kind: "tool" as const, label: view.status }
          : (live?.activity ?? null);
    box.applied = streamText;
    box.painted = true;
    const messages = live?.messages.length ? live.messages : saved;
    const streamReasoning = view.streamReasoning || live?.streamReasoning || "";
    liveByChatRef.current.set(id, {
      messages,
      streamText,
      streamReasoning,
      liveTools: live?.liveTools ?? [],
      activity,
    });
    if (shownId.current === id) {
      setStreamText(streamText);
      setStreamReasoning(streamReasoning);
      setRunningActivity(activity);
    }
  }

  function releaseHostedRun(id: string) {
    hostedHoldRef.current.delete(id);
    if (!rejoinedHostedRef.current.delete(id)) return;
    if (turnsRef.current.has(id)) turnsRef.current.delete(id);
    endTurnClock(id);
    setRunningTurns((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setBusy(turnsRef.current.size > 0);
    if (runningIdRef.current === id) {
      runningIdRef.current = "";
      setRunningId("");
      setTurnStartedAt(0);
    }
  }

  /**
   * Join a cloud chat's live socket.
   * A relaunch has no local turn, so a delta or status is what shows it is still running.
   * `idle` is not the end: the socket also closes when this watch is replaced.
   */
  function hostedFrameFromEvent(ev: { kind: string; text?: string | null; conversation?: unknown }): HostedTailFrame {
    const extra = ev.conversation as { started_at?: number; stream?: string } | null | undefined;
    const startedAt = Number(extra?.started_at ?? 0);
    return {
      kind: ev.kind,
      text: ev.text,
      startedAt: startedAt > 0 ? startedAt : undefined,
      stream: typeof extra?.stream === "string" ? extra.stream : undefined,
    };
  }

  /** The snapshot has not arrived yet. The timer starts on the first frame, not when SSH begins. */
  function beginHostedCatch(id: string) {
    clearHostedCatch(id);
    hostedCatchRef.current.set(id, {
      frames: [],
      caughtUp: false,
      painted: false,
      applied: "",
      timer: 0,
      deadline: 0,
    });
  }

  function scheduleHostedCatch(id: string, soon = false) {
    const box = hostedCatchRef.current.get(id);
    if (!box || box.caughtUp) return;
    const now = Date.now();
    if (!box.deadline) box.deadline = now + (soon ? 80 : 400);
    window.clearTimeout(box.timer);
    const wait = Math.min(soon ? 30 : 60, Math.max(0, box.deadline - now));
    box.timer = window.setTimeout(() => {
      const current = hostedCatchRef.current.get(id);
      if (!current || current.caughtUp) return;
      current.caughtUp = true;
      current.timer = 0;
      settleHostedCatchUp(id);
    }, wait);
  }

  async function ensureHostedWatch(ws: string, id: string, attempt = 0) {
    if (!ws || !id) return;
    const existing = hostedWatchesRef.current.get(id);
    if (existing?.ws === ws && existing.attempt === attempt) return;
    if (existing) stopHostedWatch(id);
    beginHostedCatch(id);
    const streamId = crypto.randomUUID();
    hostedWatchesRef.current.set(id, { streamId, ws, stop: () => {}, attempt });
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await api.onChat((ev) => {
        if (ev.stream_id !== streamId || hostedWatchesRef.current.get(id)?.streamId !== streamId) return;
        if (!acceptHostedFrame(id, ev.epoch, ev.kind)) return;
        // Stop is a status, not a failure. Clear the command line now. The saved
        // transcript arrives on the done frame that follows.
        if (ev.kind === "status" && hostedTurnStopped(ev.text)) {
          const live = liveByChatRef.current.get(id);
          if (live) liveByChatRef.current.set(id, { ...live, activity: null });
          if (shownId.current === id) setRunningActivity(null);
          return;
        }
        const box = hostedCatchRef.current.get(id);
        if (box && !box.caughtUp) {
          if (ev.kind === "done" || ev.kind === "error") {
            window.clearTimeout(box.timer);
            box.timer = 0;
            box.caughtUp = true;
            box.frames = [];
          } else if (
            ev.kind === "delta" ||
            ev.kind === "status" ||
            ev.kind === "resume" ||
            ev.kind === "shell_approval" ||
            ev.kind === "start_task" ||
            ev.kind === "task_started"
          ) {
            box.frames.push(hostedFrameFromEvent(ev));
            scheduleHostedCatch(id, ev.kind === "resume");
            return;
          } else if (ev.kind === "idle") {
            window.clearTimeout(box.timer);
            box.timer = 0;
            box.caughtUp = true;
            settleHostedCatchUp(id);
          }
        }
        const signal = hostedFollowSignal(ev.kind);
        if (signal === "running") claimHostedRun(id);
        else if (signal === "settled") releaseHostedRun(id);
        const keptMessages = () => {
          const live = liveByChatRef.current.get(id);
          return live?.messages.length ? live.messages : (shownMessages.current.get(id) ?? []);
        };
        if (ev.kind === "delta" && ev.text) {
          const live = liveByChatRef.current.get(id);
          const saved = keptMessages();
          // A chunk the transcript already shows is the replay, not a new reply.
          let streamText = `${live?.streamText ?? ""}` + ev.text;
          if (messagesShowStream(saved, streamText)) streamText = "";
          liveByChatRef.current.set(id, {
            messages: saved,
            streamText,
            streamReasoning: live?.streamReasoning ?? "",
            liveTools: live?.liveTools ?? [],
            activity: live?.activity ?? null,
          });
          if (shownId.current === id) setStreamText(streamText);
        } else if (ev.kind === "status" && ev.text) {
          const activity = { kind: "tool" as const, label: ev.text };
          const live = liveByChatRef.current.get(id);
          const saved = keptMessages();
          const prior = live?.streamText ?? "";
          const streamText = prior && messagesShowStream(saved, prior) ? "" : prior;
          const streamReasoning = hostedStatusIsTool(ev.text ?? "")
            ? appendHostedThought(live?.streamReasoning ?? "", prior)
            : (live?.streamReasoning ?? "");
          const keptText = hostedStatusIsTool(ev.text ?? "") ? "" : streamText;
          liveByChatRef.current.set(id, {
            messages: saved,
            streamText: keptText,
            streamReasoning,
            liveTools: live?.liveTools ?? [],
            activity,
          });
          if (shownId.current === id) {
            setRunningActivity(activity);
            if (keptText !== prior) setStreamText(keptText);
            if (streamReasoning !== (live?.streamReasoning ?? "")) setStreamReasoning(streamReasoning);
          }
        } else if (ev.kind === "resume") {
          const saved = shownMessages.current.get(id) ?? [];
          const view = hostedRejoinView(saved, [hostedFrameFromEvent(ev)]);
          if (!view.running) return;
          claimHostedRun(id, view.startedAt);
          const live = liveByChatRef.current.get(id);
          const activity = view.status ? { kind: "tool" as const, label: view.status } : (live?.activity ?? null);
          liveByChatRef.current.set(id, {
            messages: live?.messages.length ? live.messages : saved,
            streamText: view.streamText,
            streamReasoning: live?.streamReasoning ?? "",
            liveTools: live?.liveTools ?? [],
            activity,
          });
          if (shownId.current === id) {
            setStreamText(view.streamText);
            setRunningActivity(activity);
          }
        } else if (ev.kind === "done" && ev.conversation) {
          const incoming = (ev.conversation.messages as ChatMessage[]) ?? [];
          const live = liveByChatRef.current.get(id);
          const held = live?.messages ?? shownMessages.current.get(id) ?? [];
          if (isHostedCaptain(ev.conversation.kind, Boolean(captainRecord(id)), held, incoming)) {
            const channel = hostedCaptainTranscript(held, incoming);
            void refreshCaptains();
            if (!channel.length) {
              liveByChatRef.current.delete(id);
              return;
            }
            // The turn before the message just sent.
            if (channel !== incoming && turnsRef.current.has(id)) return;
            shownMessages.current.set(id, channel);
            liveByChatRef.current.set(id, { messages: channel, streamText: "", streamReasoning: "", liveTools: [], activity: null });
            if (shownId.current === id) {
              setMessages(channel);
              setStreamText("");
              setStreamReasoning("");
              setRunningActivity(null);
            }
            return;
          }
          // The follow socket replays the tail. A done from the turn before this
          // prompt is shorter than the messages already on screen, so it stays.
          const merged = mergeHostedTranscript(held, incoming);
          const partial = { text: live?.streamText ?? "", reasoning: live?.streamReasoning ?? "" };
          const messages = commitPartialReply(merged, partial);
          const covered = messagesShowStream(messages, partial.text, partial.reasoning);
          if (messages.length) {
            shownMessages.current.set(id, messages);
            liveByChatRef.current.set(id, {
              messages,
              streamText: covered ? "" : (live?.streamText ?? ""),
              streamReasoning: covered ? "" : (live?.streamReasoning ?? ""),
              liveTools: covered ? [] : (live?.liveTools ?? []),
              activity: null,
            });
            if (shownId.current === id) {
              setMessages(messages);
              if (covered) {
                setStreamText("");
                setStreamReasoning("");
              }
              setRunningActivity(null);
            }
          } else if (!held.length) {
            liveByChatRef.current.delete(id);
          }
        } else if (ev.kind === "idle" || ev.kind === "error") {
          if (ev.kind === "error") {
            const live = liveByChatRef.current.get(id);
            if (live) liveByChatRef.current.set(id, { ...live, activity: null });
          }
          if (shownId.current === id) setRunningActivity(null);
          // The socket also closes when the tunnel blips. One more join; a live turn replays.
          if (
            ev.kind === "idle" &&
            attempt < 1 &&
            rejoinedHostedRef.current.has(id) &&
            hostedWatchesRef.current.get(id)?.streamId === streamId
          ) {
            hostedWatchesRef.current.get(id)?.stop();
            hostedWatchesRef.current.delete(id);
            void ensureHostedWatch(ws, id, attempt + 1);
          }
        }
      });
      const current = hostedWatchesRef.current.get(id);
      if (!current || current.streamId !== streamId) {
        unlisten();
        return;
      }
      current.stop = unlisten;
      await api.hostedFollow(ws, streamId, id);
    } catch {
      unlisten?.();
      if (hostedWatchesRef.current.get(id)?.streamId === streamId) hostedWatchesRef.current.delete(id);
    }
  }

  /** The open cloud chat. Frames paint here, including a turn that was already running. */
  function watchHosted(ws: string, id: string) {
    if (!ws || !id) return;
    void streamWatch(ws).then((on) => {
      if (!on) void ensureHostedWatch(ws, id);
    });
  }

  /** Every cloud chat in this project. A relaunch joins them so a quiet tool still counts as running. */
  function armHostedRuns(ws: string, ids: readonly string[]) {
    const key = projectKey(ws);
    // Turns already joined keep their own stream. Only discovery moves with the project.
    for (const other of [...streamWatches.keys()]) if (other !== key) dropStreamWatch(other);
    void streamWatch(ws).then((on) => {
      if (on) for (const id of [...hostedWatchesRef.current.keys()]) stopHostedWatch(id);
      else armLegacyRuns(ws, ids);
    });
  }

  function armLegacyRuns(ws: string, ids: readonly string[]) {
    const want = new Set(ids.filter(Boolean));
    for (const [id, row] of hostedWatchesRef.current) {
      if (row.ws !== ws || !want.has(id)) stopHostedWatch(id);
    }
    for (const id of want) void ensureHostedWatch(ws, id);
  }

  const finishEvents = new Map<string, { at: string; durationMs?: number | null }[]>();

  async function withBackfilledTimes(ws: string, id: string, messages: ChatMessage[]): Promise<ChatMessage[]> {
    if (!messages.some((message) => message.role === "assistant" && !(message.finishedAt ?? "").trim())) {
      return messages;
    }
    let events = finishEvents.get(id);
    if (!events) {
      try {
        const rows = await api.usageForConversation(id, ws);
        events = rows.map((row) => ({ at: row.recorded_at, durationMs: row.duration_ms }));
      } catch {
        events = [];
      }
      finishEvents.set(id, events);
    }
    return backfillFinishedAt(messages, events);
  }
  scope.noteHostedTranscript = noteHostedTranscript;
  scope.watchHosted = watchHosted;
  scope.ensureHostedWatch = async (ws, id) => watchHosted(ws, id);
  scope.withBackfilledTimes = withBackfilledTimes;
  return {
    watchHosted,
    armHostedRuns,
    noteHostedTranscript,
  };
}
