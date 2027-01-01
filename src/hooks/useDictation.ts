import { useEffect, useRef, useState, type RefObject } from "react";
import { isDictationHotkey } from "../lib/hotkeys";
import { loadMicDevice, MAX_DICTATION_MS, type TranscriptInsert } from "../lib/speech";
import { startVoiceRecording, type VoiceRecording } from "../lib/voice-recorder";
import { prepareSpeech, speechState } from "./useSpeech";

export type DictationPhase = "idle" | "starting" | "recording" | "transcribing";
export type ApplyTranscript = (draft: string, start: number, end: number) => TranscriptInsert;

/** A press longer than this is push-to-talk. A shorter one toggles. */
const HOLD_MS = 450;
/** Shorter clips are accidental taps. */
const MIN_CLIP_MS = 300;

type Claim = { el: () => HTMLElement | null; busy: () => boolean };
const claims = new Set<Claim>();

/** With several composers on screen, the shortcut goes to the busy, focused, or topmost one. */
function claimFor(): Claim | undefined {
  const live = (el: Element | null) => Boolean(el && el.getClientRects().length && !el.closest('[inert], [aria-hidden="true"]'));
  const shown = [...claims].filter((claim) => live(claim.el()));
  const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(live);
  const dialog = dialogs[dialogs.length - 1];
  const reachable = dialog ? shown.filter((claim) => dialog.contains(claim.el())) : shown;
  return (
    shown.find((claim) => claim.busy()) ??
    reachable.find((claim) => claim.el()?.contains(document.activeElement)) ??
    reachable[reachable.length - 1]
  );
}

export function useDictation({
  box,
  area,
  draft,
  owner,
  mac,
  onDictate,
  onCheck,
  onDraft,
  onSend,
  onError,
}: {
  box: RefObject<HTMLElement | null>;
  area: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  /** The chat this composer writes to. */
  owner: string;
  mac: boolean;
  onDictate?: (blob: Blob, mime: string) => Promise<ApplyTranscript | null>;
  /** False keeps the microphone closed, for example while no model is installed. */
  onCheck?: () => Promise<boolean>;
  onDraft: (text: string) => void;
  onSend: () => void;
  onError?: (message: string) => void;
}) {
  const [phase, setPhaseState] = useState<DictationPhase>("idle");
  const [recording, setRecording] = useState<VoiceRecording | null>(null);
  const [sendNext, setSendNext] = useState<string | null>(null);
  const now = useRef({ phase: "idle" as DictationPhase, run: 0, rec: null as VoiceRecording | null, send: false, pressedAt: 0 });
  const origin = useRef({ draft, owner, onDraft, start: 0, end: 0 });
  const latest = useRef({ draft, owner, onDictate, onCheck, onDraft, onSend, onError });
  latest.current = { draft, owner, onDictate, onCheck, onDraft, onSend, onError };

  const setPhase = (next: DictationPhase) => {
    now.current.phase = next;
    setPhaseState(next);
  };

  const cancel = () => {
    const s = now.current;
    s.run++;
    s.rec?.cancel();
    s.rec = null;
    s.pressedAt = 0;
    setRecording(null);
    setPhase("idle");
  };

  const finish = (send = false) => {
    const s = now.current;
    const rec = s.rec;
    const dictate = latest.current.onDictate;
    if (s.phase === "starting") return cancel();
    if (s.phase !== "recording" || !rec || !dictate) return;
    const clip = rec.stop();
    s.rec = null;
    s.pressedAt = 0;
    setRecording(null);
    if (clip.ms < MIN_CLIP_MS && clip.samples.length) return cancel();
    if (!clip.samples.length) {
      latest.current.onError?.("The microphone did not pick up any audio.");
      return cancel();
    }
    if (!clip.sound) {
      latest.current.onError?.("No sound came through. Check that the right microphone is selected.");
      return cancel();
    }
    s.send = send || speechState().prefs.autoSend;
    const run = ++s.run;
    setPhase("transcribing");
    dictate(clip.wav, "audio/wav")
      .then((apply) => {
        if (s.run !== run) return;
        setPhase("idle");
        if (!apply) return;
        const from = origin.current;
        if (latest.current.owner !== from.owner) {
          // The user moved to another chat. The words belong to the one they were spoken in.
          from.onDraft(apply(from.draft, from.start, from.end).text);
          return;
        }
        const current = area.current?.value ?? latest.current.draft;
        const same = current === from.draft;
        const next = apply(current, same ? from.start : current.length, same ? from.end : current.length);
        if (next.text === current) {
          latest.current.onError?.("Didn't catch that. Try speaking again.");
          return;
        }
        latest.current.onDraft(next.text);
        if (s.send) {
          setSendNext(next.text);
          return;
        }
        requestAnimationFrame(() => {
          const node = area.current;
          if (!node) return;
          node.focus();
          node.setSelectionRange(next.cursor, next.cursor);
        });
      })
      .catch((err) => {
        if (s.run !== run) return;
        setPhase("idle");
        latest.current.onError?.(err instanceof Error ? err.message : String(err));
      });
  };

  const start = async () => {
    const s = now.current;
    if (s.phase !== "idle" || !latest.current.onDictate) return;
    const run = ++s.run;
    const { draft, owner, onDraft, onCheck } = latest.current;
    const el = area.current;
    // A field that was never focused reports its caret at the start.
    const placed = el && (document.activeElement === el || el.selectionEnd > 0);
    origin.current = {
      draft,
      owner,
      onDraft,
      start: placed ? el.selectionStart : draft.length,
      end: placed ? el.selectionEnd : draft.length,
    };
    setPhase("starting");
    try {
      if (onCheck && !(await onCheck())) {
        if (s.run === run) cancel();
        return;
      }
      if (s.run !== run) return;
      prepareSpeech();
      const { prefs } = speechState();
      const rec = await startVoiceRecording({
        deviceId: loadMicDevice(),
        clean: prefs.noiseSuppression,
        autoStopMs: prefs.autoStop * 1000,
        maxMs: MAX_DICTATION_MS,
        onEnd: () => api.current.finish(),
      });
      if (s.run !== run) return rec.cancel();
      s.rec = rec;
      setRecording(rec);
      setPhase("recording");
    } catch (err) {
      if (s.run !== run) return;
      cancel();
      latest.current.onError?.(err instanceof Error ? err.message : String(err));
    }
  };

  const toggle = () => (now.current.phase === "idle" ? void start() : finish());

  /** Press and release. Holding talks until release, tapping toggles. */
  const press = () => {
    const s = now.current;
    if (s.phase === "idle") {
      void start();
      s.pressedAt = Date.now();
    } else if (s.phase === "recording") finish();
  };
  const release = () => {
    const s = now.current;
    const held = s.pressedAt ? Date.now() - s.pressedAt : 0;
    s.pressedAt = 0;
    if (held >= HOLD_MS && s.phase === "recording") finish();
  };

  const api = useRef({ start, finish, cancel, toggle, press, release });
  api.current = { start, finish, cancel, toggle, press, release };

  useEffect(() => () => {
    now.current.run++;
    now.current.rec?.cancel();
    now.current.rec = null;
    now.current.phase = "idle";
  }, []);

  // Leaving the chat ends the recording and keeps what was said for that chat.
  useEffect(() => {
    if (origin.current.owner === owner) return;
    if (now.current.phase === "recording") api.current.finish();
    else if (now.current.phase === "starting") api.current.cancel();
  }, [owner]);

  // Send once the parent holds the new draft.
  useEffect(() => {
    if (sendNext == null) return;
    if (draft !== sendNext) {
      const timer = window.setTimeout(() => setSendNext(null), 1000);
      return () => window.clearTimeout(timer);
    }
    setSendNext(null);
    latest.current.onSend();
  }, [sendNext, draft]);

  const enabled = Boolean(onDictate);
  useEffect(() => {
    if (!enabled) return;
    const claim: Claim = { el: () => box.current, busy: () => now.current.phase !== "idle" };
    claims.add(claim);
    const down = (ev: KeyboardEvent) => {
      if (!isDictationHotkey(ev, mac) || !speechState().prefs.shortcut || claimFor() !== claim) return;
      ev.preventDefault();
      ev.stopPropagation();
      api.current.press();
    };
    const up = (ev: KeyboardEvent) => {
      if (now.current.pressedAt && (ev.code === "KeyD" || ev.key.toLowerCase() === "d" || ev.key === "Meta" || ev.key === "Control")) api.current.release();
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => {
      claims.delete(claim);
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
    };
  }, [enabled, mac, box]);

  const active = phase !== "idle";
  useEffect(() => {
    if (!active) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.isComposing) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        api.current.cancel();
      } else if (ev.key === "Enter" && !ev.shiftKey && now.current.phase === "recording") {
        const target = ev.target as HTMLElement | null;
        const elsewhere = target && target !== document.body && !box.current?.contains(target);
        if (elsewhere || (target?.tagName === "BUTTON" && !target.hasAttribute("data-dictation-done"))) return;
        ev.preventDefault();
        ev.stopPropagation();
        api.current.finish(mac ? ev.metaKey : ev.ctrlKey);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, mac, box]);

  return { phase, recording, ...api.current };
}
