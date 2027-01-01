import { useEffect, useRef, useState, type RefObject } from "react";
import { motion } from "motion/react";
import { cn } from "../../lib/cn";
import { orderedVoiceTrace } from "../../lib/mic-capture";
import { dictationHotkeyLabel } from "../../lib/hotkeys";
import { audioInputDevices, clockLabel, loadMicDevice, MAX_DICTATION_MS, saveMicDevice, type MicDevice } from "../../lib/speech";
import { previewTail, type Preview } from "../../lib/speech-stream";
import * as api from "../../lib/tauri";
import { speechState } from "../../hooks/useSpeech";
import { cancelFileTranscript, fileProgress, useFileTranscripts } from "../../hooks/useFileTranscripts";
import type { useDictation } from "../../hooks/useDictation";
import { isMacOS } from "../WindowButtons";
import type { VoiceRecording } from "../../lib/voice-recorder";
import { Symbol } from "../Symbol";
import { composerIconClass } from "../ui/styles";
import { filterPicker, PickerMenu, type PickerItem, type PickerSection } from "./PickerMenu";

const BAR_STEP = 5;

/** Scrolling microphone levels, newest on the right. Fills the width it is given. */
export function VoiceWave({
  recording,
  height = 22,
  className = "",
}: {
  recording: Pick<VoiceRecording, "trace" | "written"> | null;
  height?: number;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(12);
  const [levels, setLevels] = useState<number[]>([]);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const fit = () => setCount(Math.max(4, Math.min(160, Math.floor(el.clientWidth / BAR_STEP))));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!recording) {
      setLevels([]);
      return;
    }
    let seen = -1;
    let frame = 0;
    const tick = () => {
      if (seen !== recording.written.current) {
        seen = recording.written.current;
        setLevels(orderedVoiceTrace(recording.trace, seen));
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [recording]);
  return (
    <div
      ref={host}
      aria-hidden
      className={cn("flex min-w-0 items-center justify-end gap-[2px] overflow-hidden [mask-image:linear-gradient(to_right,transparent,black_30%)]", className)}
      style={{ height }}
    >
      {Array.from({ length: count }, (_, i) => {
        const level = levels[levels.length - count + i] ?? 0;
        return (
          <span
            key={i}
            className="w-[3px] shrink-0 rounded-full bg-current transition-[height] duration-100 ease-out motion-reduce:transition-none"
            style={{ height: Math.max(3, Math.round(3 + level * (height - 3))), opacity: 0.35 + level * 0.65 }}
          />
        );
      })}
    </div>
  );
}

export function useElapsed(since: number | undefined): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!since) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 250);
    return () => window.clearInterval(timer);
  }, [since]);
  return since ? Math.max(0, Date.now() - since) : 0;
}

const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** Takes over the composer toolbar while recording. */
function DictationBar({
  recording,
  compact,
  sendKey,
  autoSend,
  onCancel,
  onDone,
}: {
  recording: VoiceRecording;
  compact: boolean;
  sendKey: string;
  autoSend: boolean;
  onCancel: () => void;
  onDone: () => void;
}) {
  const elapsed = useElapsed(recording.startedAt);
  const left = MAX_DICTATION_MS - elapsed;
  const ending = left < 30_000;
  return (
    <motion.div
      role="group"
      aria-label="Dictation"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className={cn("flex min-w-0 items-center gap-1.5", compact ? "w-44" : "flex-1 pl-2")}
      onMouseDown={keepFocus}
    >
      <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-err motion-reduce:animate-none" />
      <span className={cn("shrink-0 text-[12px] tabular-nums", ending ? "text-warn" : "text-ink/80")} title={recording.device || undefined}>
        {ending ? `${clockLabel(left)} left` : clockLabel(elapsed)}
      </span>
      <VoiceWave recording={recording} className="mx-1 flex-1 text-accent" />
      {compact ? null : (
        <span className="hidden shrink-0 pr-1 text-[11px] text-muted @lg:inline">
          ↵ {autoSend ? "send" : "done"}
          {autoSend ? "" : ` · ${sendKey}↵ send`}
        </span>
      )}
      <button type="button" aria-label="Cancel dictation" title="Cancel (Esc)" onClick={onCancel} className={`${composerIconClass} text-muted hover:bg-wash hover:text-ink`}>
        <Symbol name="xmark" className="size-3" />
      </button>
      <button
        type="button"
        data-dictation-done=""
        aria-label="Finish dictation"
        title={autoSend ? "Finish and send (↵)" : "Finish (↵)"}
        onClick={onDone}
        className={`${composerIconClass} bg-accent text-on-accent hover:bg-accent-hover`}
      >
        <Symbol name={autoSend ? "arrow.up" : "checkmark"} className="size-3.5" />
      </button>
    </motion.div>
  );
}

/** Shown in place of the mic while the model works. Clicking drops the result. */
function TranscribingChip({ compact, label, onCancel }: { compact: boolean; label: string; onCancel: () => void }) {
  return (
    <button
      type="button"
      onMouseDown={keepFocus}
      onClick={onCancel}
      aria-label="Cancel transcription"
      title="Cancel (Esc)"
      className="group/stt flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-wash px-2.5 text-[11px] text-muted hover:bg-wash-strong hover:text-ink"
    >
      <span aria-hidden className="size-3 animate-spin rounded-full border-[1.5px] border-current/30 border-t-current group-hover/stt:hidden" />
      <Symbol name="xmark" className="hidden size-3 group-hover/stt:block" />
      <span role="status">{compact ? "" : label}</span>
    </button>
  );
}

type Dictation = ReturnType<typeof useDictation>;

export function ComposerDictation({ dictation, compact }: { dictation: Dictation; compact: boolean }) {
  if (!dictation.recording) return null;
  return (
    <DictationBar
      recording={dictation.recording}
      compact={compact}
      sendKey={isMacOS() ? "⌘" : "Ctrl+"}
      autoSend={speechState().prefs.autoSend}
      onCancel={dictation.cancel}
      onDone={() => dictation.finish()}
    />
  );
}

/** Words heard so far. Only a preview: the draft gets the finished text. */
export function DictationPreview({ preview, className = "" }: { preview: Preview | null; className?: string }) {
  if (!preview || !(preview.settled.trim() || preview.pending.trim())) return null;
  const { settled, pending } = previewTail(preview);
  return (
    <p aria-live="off" className={cn("m-0 text-[13px] leading-relaxed break-words text-ink/80 select-none", className)}>
      {settled}
      {settled && pending ? " " : ""}
      <span className="text-muted">{pending}</span>
    </p>
  );
}

/** Recordings being turned into transcripts for this composer. */
export function FileTranscripts({ owner, className = "" }: { owner: string; className?: string }) {
  const jobs = useFileTranscripts(owner);
  if (!jobs.length) return null;
  return (
    <div className={cn("grid gap-1", className)}>
      {jobs.map((job) => {
        const share = fileProgress(job);
        return (
          <div key={job.id} className="flex items-center gap-2 text-[12px] text-muted">
            <span aria-hidden className="size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current/30 border-t-current" />
            <span role="status" className="min-w-0 truncate">Transcribing {job.name}</span>
            <span className="shrink-0 tabular-nums">{share != null ? `${share}%` : job.doneMs ? clockLabel(job.doneMs) : ""}</span>
            <button
              type="button"
              aria-label={`Stop transcribing ${job.name}`}
              title="Stop"
              onClick={() => cancelFileTranscript(job.id)}
              className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-wash hover:text-ink"
            >
              <Symbol name="xmark" className="size-2.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export type MicAction = { key: string; label: string; icon: string; run: () => void };

/** Click to dictate, hold to talk, right-click to pick a microphone. */
export function MicButton({
  dictation,
  leads,
  compact,
  actions = [],
  recent = false,
  onSettings,
}: {
  dictation: Dictation;
  leads: boolean;
  compact: boolean;
  actions?: MicAction[];
  /** Offer earlier dictations in the menu. */
  recent?: boolean;
  onSettings?: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [history, setHistory] = useState<api.DictationRow[]>([]);
  const [devices, setDevices] = useState<MicDevice[]>([]);
  const [deviceId, setDeviceId] = useState(loadMicDevice);
  const { phase } = dictation;

  async function openMenu() {
    setDeviceId(loadMicDevice());
    setMenu(true);
    if (recent && speechState().prefs.history) void api.speechHistory().then((rows) => setHistory(rows.slice(0, 5)), () => setHistory([]));
    else setHistory([]);
    const media = navigator.mediaDevices;
    if (!media?.enumerateDevices) return;
    try {
      const rows = await media.enumerateDevices();
      const listed = audioInputDevices(rows);
      const hidden = rows.some((row) => row.kind === "audioinput" && (!row.deviceId || !row.label));
      if (!hidden) return setDevices(listed);
      const probe = await media.getUserMedia({ audio: true });
      probe.getTracks().forEach((track) => track.stop());
      setDevices(audioInputDevices(await media.enumerateDevices()));
    } catch {
      setDevices([]);
    }
  }

  if (phase === "transcribing" || phase === "rewriting") {
    return <TranscribingChip compact={compact} label={phase === "rewriting" ? "Rewriting…" : "Transcribing…"} onCancel={dictation.cancel} />;
  }
  const { prefs } = speechState();
  const key = prefs.shortcut ? ` (${dictationHotkeyLabel(isMacOS(), prefs.keys)})` : "";
  const more: PickerSection[] = [
    {
      key: "more",
      label: "Actions",
      items: actions.map((action) => ({
        key: action.key,
        label: action.label,
        icon: action.icon,
        onPick: () => {
          setMenu(false);
          action.run();
        },
      })),
    },
    {
      key: "recent",
      label: "Recent dictations",
      items: history.map((row): PickerItem => ({
        key: `recent:${row.id}`,
        label: row.text.replace(/\s+/g, " "),
        title: row.text,
        icon: "clock",
        onPick: () => {
          setMenu(false);
          dictation.insert(row.text);
        },
      })),
    },
  ].filter((section) => section.items.length);
  return (
    <>
      <button
        ref={button}
        type="button"
        onMouseDown={keepFocus}
        onPointerDown={(event) => {
          if (event.button !== 0 || event.ctrlKey) return;
          dictation.press();
          window.addEventListener("pointerup", dictation.release, { once: true });
        }}
        onClick={(event) => {
          // Pointer presses are handled above. This is the keyboard.
          if (event.detail === 0) dictation.toggle();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void openMenu();
        }}
        aria-label="Dictate"
        aria-busy={phase === "starting" || undefined}
        title={`Dictate${key}. Hold to talk, right-click for ${actions.length ? "more options" : "microphones"}.`}
        className={`${composerIconClass} ${phase === "starting" ? "animate-pulse" : ""} ${
          leads ? "ml-0.5 bg-ink text-canvas hover:opacity-85" : "text-muted hover:bg-wash hover:text-ink"
        }`}
      >
        <Symbol name="mic" className="size-3.5" />
      </button>
      {menu ? (
        <MicSelect
          devices={devices}
          more={more}
          value={deviceId}
          anchor={button}
          onPick={(id) => {
            saveMicDevice(id);
            setDeviceId(id);
            setMenu(false);
          }}
          onSettings={onSettings}
          onClose={() => setMenu(false)}
        />
      ) : null}
    </>
  );
}

function MicSelect({
  devices,
  more,
  value,
  anchor,
  onPick,
  onSettings,
  onClose,
}: {
  devices: MicDevice[];
  more: PickerSection[];
  value: string;
  anchor: RefObject<HTMLButtonElement | null>;
  onPick: (id: string) => void;
  onSettings?: () => void;
  onClose: () => void;
}) {
  const known = devices.some((device) => device.id === value);
  const sections: PickerSection[] = [
    ...more.filter((section) => section.key === "more"),
    {
      key: "mics",
      label: "Microphone",
      items: [{ id: "", label: "System default" }, ...devices].map((device) => ({
        key: `mic:${device.id}`,
        label: device.label,
        icon: "mic",
        current: device.id === (known ? value : ""),
        onPick: () => onPick(device.id),
      })),
    },
    ...more.filter((section) => section.key !== "more"),
  ];
  return (
    <PickerMenu
      anchor={anchor}
      label="Microphone"
      placeholder={more.length ? "Search" : "Search microphones"}
      empty={(query) => (more.length ? `Nothing matches “${query}”` : `No microphones match “${query}”`)}
      align="right"
      width={280}
      sections={(query) => filterPicker(sections, query)}
      action={
        onSettings
          ? () => ({
              key: "settings",
              label: "Voice settings",
              icon: "gearshape",
              action: true,
              onPick: () => {
                onClose();
                onSettings();
              },
            })
          : undefined
      }
      onClose={onClose}
    />
  );
}
