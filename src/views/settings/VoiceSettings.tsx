import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { useElapsed, VoiceWave } from "../../components/composer/DictationBar";
import { Symbol } from "../../components/Symbol";
import { useInnerEscape } from "../../components/ui/dialog";
import { Segmented } from "../../components/ui/nav";
import { OptionSelect } from "../../components/ui/option-select";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { isMacOS } from "../../components/WindowButtons";
import {
  cancelSpeechDownload,
  downloadSpeech,
  loadSpeech,
  pickSpeechModel,
  prepareSpeech,
  refreshSpeech,
  removeSpeech,
  saveSpeechOption,
  saveVoicePrefs,
  tidyDictation,
  transcribeClip,
  useSpeech,
  type SpeechState,
} from "../../hooks/useSpeech";
import { cn } from "../../lib/cn";
import { dictationHotkeyLabel } from "../../lib/hotkeys";
import {
  activeSpeechModel,
  audioInputDevices,
  AUTO_STOP_CHOICES,
  clockLabel,
  loadMicDevice,
  saveMicDevice,
  SPEECH_LANGUAGES,
  speechLanguageFor,
  speechLanguageLabel,
  speechLanguagesFor,
  speechSizeLabel,
  suggestedSpeechModel,
  type MicDevice,
  type SpeechModel,
} from "../../lib/speech";
import * as api from "../../lib/tauri";
import { micQuality, type MicQuality } from "../../lib/voice-audio";
import { startVoiceRecording, type VoiceClip, type VoiceRecording } from "../../lib/voice-recorder";
import { useApp } from "../../state/app-state";
import { Choice, detailClass, Group, Page, Row, Toggle } from "./SettingsChrome";
import { CopyAction, hoverActions, RowAction, Tag, thisComputer } from "./SettingsList";
import { CleanupSettings, HistorySettings, PrefToggle, RecordingSettings, SavedText, ShortcutPicker } from "./VoiceExtras";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function useFail() {
  const { setFlash } = useApp();
  return useCallback((err: unknown) => setFlash({ kind: "err", text: errorText(err) }), [setFlash]);
}

export function VoicePane() {
  const speech = useSpeech();
  const fail = useFail();
  const active = activeSpeechModel(speech.modelId, speech.rows);
  const picks = Boolean(active?.picks_language);
  const language = active ? speechLanguageFor(active, speech.language) : "en";
  const { prefs } = speech;
  const keys = dictationHotkeyLabel(isMacOS(), prefs.keys);

  useEffect(() => {
    void loadSpeech().then(refreshSpeech);
  }, []);

  const models = <Models key="models" speech={speech} active={active} />;
  const check = <MicCheck key="check" speech={speech} canTranscribe={Boolean(active)} />;
  return (
    <Page title="Voice" text={`Speak instead of typing. Speech is transcribed on ${thisComputer()}, and your audio never leaves it.`}>
      <Status speech={speech} active={active} keys={prefs.shortcut ? keys : ""} />
      {active ? [check, models] : [models, check]}

      <Group title="Recognition">
        <Row
          title="Spoken language"
          text={
            picks
              ? "Choosing one is faster and more reliable than detecting it."
              : active && !active.english
                ? `${active.label} hears which language you speak.`
                : "Use a multilingual model to dictate in other languages."
          }
        >
          <div className="w-52">
            <OptionSelect
              flat
              label="Spoken language"
              disabled={!picks}
              value={language}
              options={active && picks ? speechLanguagesFor(active) : SPEECH_LANGUAGES}
              onValueChange={(language) => void saveSpeechOption({ language }).catch(fail)}
            />
          </div>
        </Row>
        {active?.translate && language !== "en" ? (
          <Toggle
            title="Translate to English"
            text="Write down what you say in English."
            checked={speech.translate}
            onChange={(translate) => void saveSpeechOption({ translate }).catch(fail)}
          />
        ) : null}
        <SavedText
          option="vocabulary"
          saved={speech.vocabulary}
          title="Custom vocabulary"
          text={`Names and technical terms to recognize, separated by commas.${active?.streams ? " With terms here, live text arrives after each pause." : ""}`}
          placeholder="TwanAgent, Tauri, Kubernetes, kubectl"
          maxLength={600}
        />
        <PrefToggle prefs={prefs} flag="projectWords" title="Learn names from the project" text="Recognizes the project name, file names, and code names, so “use dictation” becomes “useDictation”." />
      </Group>

      <CleanupSettings speech={speech} />

      <Group title="Dictation">
        <PrefToggle
          prefs={prefs}
          flag="livePreview"
          title="Show text while talking"
          text={active?.streams ? "Your words appear as you speak." : "Your words appear after each pause."}
        />
        <Choice
          title="Stop when you pause"
          text="Finish recording after this much silence."
          value={String(prefs.autoStop)}
          options={AUTO_STOP_CHOICES.map((s) => ({ id: String(s), label: s ? `${s}s` : "Off" }))}
          onChange={(id) => saveVoicePrefs({ autoStop: Number(id) })}
        />
        <Toggle
          title="Send automatically"
          text="Send the message as soon as it's transcribed."
          checked={prefs.autoSend}
          onChange={(autoSend) => saveVoicePrefs({ autoSend })}
        />
        <Toggle
          title="Keyboard shortcut"
          text={`Press ${keys} to start or finish, or hold it while you talk.`}
          checked={prefs.shortcut}
          onChange={(shortcut) => saveVoicePrefs({ shortcut })}
        />
        {prefs.shortcut ? <ShortcutPicker prefs={prefs} /> : null}
        <div className="flex flex-wrap gap-x-5 gap-y-1.5 px-3.5 pt-2 text-[12px] text-muted">
          <Hint keys="↵">Finish</Hint>
          <Hint keys={isMacOS() ? "⌘↵" : "Ctrl+↵"}>Finish and send</Hint>
          <Hint keys="Esc">Cancel</Hint>
          <span>Hold the mic to talk. Right-click it to switch microphones or annotate {isMacOS() ? "a screenshot" : "an image"}.</span>
        </div>
      </Group>

      <RecordingSettings speech={speech} ready={Boolean(active)} />
      <HistorySettings prefs={prefs} />
    </Page>
  );
}

function Kbd({ children }: { children: string }) {
  return <kbd className="rounded-[5px] bg-ink/[0.07] px-1.5 py-0.5 font-sans text-[11px] text-ink/80">{children}</kbd>;
}

function Hint({ keys, children }: { keys: string; children: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <Kbd>{keys}</Kbd>
      {children}
    </span>
  );
}

function useDownload() {
  const { setFlash } = useApp();
  const fail = useFail();
  return (model: SpeechModel) =>
    void downloadSpeech(model.id).then((done) => {
      if (done) setFlash({ kind: "ok", text: `${model.label} is ready. You can dictate now.` });
    }, fail);
}

function summary(model: SpeechModel, speech: SpeechState): string {
  if (model.english) return model.label;
  const code = speechLanguageFor(model, speech.language);
  const language = code !== "auto" ? speechLanguageLabel(code) : model.languages.includes("*") ? "Any language" : `${model.languages.length} languages`;
  return `${model.label} · ${language}${model.translate && speech.translate && code !== "en" ? " → English" : ""}`;
}

function Status({ speech, active, keys }: { speech: SpeechState; active: SpeechModel | null; keys: string }) {
  const download = useDownload();
  const busy = speech.download.phase === "downloading" ? speech.rows.find((m) => speech.download.phase === "downloading" && m.id === speech.download.id) : undefined;
  const pick = suggestedSpeechModel(speech.rows, navigator.language);
  return (
    <div className={cn("flex flex-wrap items-center gap-3.5 rounded-[12px] p-3.5", active ? "bg-ink/[0.03]" : "bg-accent/[0.08] ring-1 ring-accent/30 ring-inset")}>
      <span className={cn("relative flex size-10 shrink-0 items-center justify-center rounded-full", active ? "bg-ok/12 text-ok" : "bg-accent/15 text-accent")}>
        <Symbol name="mic.fill" className="size-[18px]" />
      </span>
      <div className="min-w-48 flex-1">
        <div className="text-[14px] font-medium text-ink">
          {!speech.loaded ? "Checking voice models…" : active ? "Dictation is ready" : busy ? `Setting up ${busy.label}` : "Set up dictation"}
        </div>
        <div className="mt-0.5 text-[12px] leading-[1.45] text-muted">
          {!speech.loaded
            ? " "
            : active
              ? summary(active, speech)
              : busy
                ? "You can close Settings. The download keeps going."
                : pick
                  ? `Download a voice model once. ${pick.label} (${speechSizeLabel(pick.bytes)}) is a good start.`
                  : "Voice models are not available here."}
        </div>
      </div>
      {active ? (
        keys ? (
          <span className="flex items-center gap-1.5 text-[12px] text-muted">
            <Kbd>{keys}</Kbd> to dictate
          </span>
        ) : null
      ) : speech.loaded && !busy && pick ? (
        <Button variant="primary" onClick={() => download(pick)}>
          <Symbol name="arrow.down.to.line" className="size-3.5" />
          Download
        </Button>
      ) : null}
    </div>
  );
}

type Family = "english" | "multi";

function Models({ speech, active }: { speech: SpeechState; active: SpeechModel | null }) {
  const [family, setFamily] = useState<Family | null>(null);
  const loading = speech.download.phase === "downloading" ? speech.download.id : "";
  const lead = active ?? speech.rows.find((m) => m.id === loading) ?? suggestedSpeechModel(speech.rows, navigator.language);
  const shown: Family = family ?? (!lead || lead.english ? "english" : "multi");
  const used = speech.rows.reduce((sum, row) => sum + (row.stored ?? (row.status === "ready" ? row.bytes : 0)), 0);
  const installed = (english: boolean) => speech.rows.filter((m) => m.english === english && m.status === "ready").length;
  const badge = (n: number) => (n ? <span className="ml-1 text-muted tabular-nums">{n}</span> : undefined);
  return (
    <Group
      title="Voice models"
      text={used ? `${speechSizeLabel(used)} on ${thisComputer()}` : "Pick the model that fits your language and computer."}
      action={
        <Segmented
          look="flat"
          label="Model languages"
          value={shown}
          onChange={setFamily}
          options={[
            { id: "english", label: "English", badge: badge(installed(true)) },
            { id: "multi", label: "Multilingual", badge: badge(installed(false)) },
          ]}
        />
      }
    >
      <div className="grid gap-1.5 px-3.5 pt-1" role="radiogroup" aria-label="Voice model">
        {speech.rows.filter((m) => m.english === (shown === "english")).map((model) => (
          <ModelRow key={model.id} model={model} speech={speech} on={active?.id === model.id} />
        ))}
      </div>
    </Group>
  );
}

function Meter({ label, value, on }: { label: string; value: number; on: boolean }) {
  return (
    <span className="flex items-center gap-1.5 text-[11px] text-muted" title={`${label}: ${value} of 3`}>
      <span className="w-[52px]">{label}</span>
      <span className="flex gap-[3px]" aria-label={`${label} ${value} of 3`}>
        {[1, 2, 3].map((n) => (
          <span key={n} className={cn("h-1.5 w-3 rounded-full", n <= value ? (on ? "bg-accent" : "bg-ink/45") : "bg-ink/10")} />
        ))}
      </span>
    </span>
  );
}

function timeLeft(bytes: number, speed: number): string {
  if (speed <= 0) return "";
  const s = Math.ceil(bytes / speed);
  return s < 60 ? `${Math.max(1, s)}s left` : `${Math.ceil(s / 60)} min left`;
}

function ModelRow({ model, speech, on }: { model: SpeechModel; speech: SpeechState; on: boolean }) {
  const fail = useFail();
  const download = useDownload();
  const ref = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  useInnerEscape(ref, confirm, () => setConfirm(false));
  const { status } = model;
  const ready = status === "ready";
  const job = speech.download.phase === "downloading" && speech.download.id === model.id ? speech.download : null;
  const blocked = speech.download.phase === "downloading" && !job;
  const got = job ? job.received : status === "partial" ? (model.stored ?? 0) : 0;
  const share = Math.min(100, (got / model.bytes) * 100);
  const choose = () => {
    if (ready && !on) void pickSpeechModel(model.id).catch(fail);
  };
  const remove = () => {
    setRemoving(true);
    void removeSpeech(model.id)
      .catch(fail)
      .finally(() => {
        setRemoving(false);
        setConfirm(false);
      });
  };

  return (
    <div
      ref={ref}
      className={cn(
        "group/row @container rounded-[12px] px-3 py-2.5",
        controlTransition,
        on ? "bg-accent/[0.08] ring-1 ring-accent/45 ring-inset" : "bg-ink/[0.03] hover:bg-ink/[0.05]",
      )}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          role="radio"
          aria-checked={on}
          aria-label={model.label}
          disabled={!ready}
          onClick={choose}
          className={cn("flex min-w-0 flex-1 items-center gap-3 rounded-[8px] text-left enabled:cursor-pointer", focusRing)}
        >
          <span aria-hidden className={cn("flex size-4 shrink-0 items-center justify-center rounded-full", controlTransition, on ? "bg-accent text-on-accent" : ready ? "ring-1 ring-ink/25 ring-inset" : "ring-1 ring-ink/10 ring-inset")}>
            {on ? <Symbol name="checkmark" className="size-2.5" /> : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="truncate text-[13px] font-medium text-ink">{model.label}</span>
              <span className="shrink-0 text-[11px] text-muted tabular-nums">{speechSizeLabel(model.bytes)}</span>
              {on ? <Tag tone="accent">In use</Tag> : model.recommended ? <Tag>Recommended</Tag> : null}
              {model.streams ? <Tag title="Shows your words while you talk">Live</Tag> : null}
            </span>
            <span className={cn("block truncate", detailClass)} title={model.note}>{model.note}</span>
          </span>
          <span className="hidden shrink-0 gap-0.5 @md:grid">
            <Meter label="Speed" value={model.speed} on={on} />
            <Meter label="Accuracy" value={model.accuracy} on={on} />
          </span>
        </button>
        <div className="flex w-[132px] shrink-0 items-center justify-end gap-1">
          {confirm ? (
            <>
              <Button size="sm" variant="toolbar" className="h-7" disabled={removing} onClick={() => setConfirm(false)}>
                Keep
              </Button>
              <Button size="sm" variant="danger" disabled={removing} onClick={remove}>
                Delete
              </Button>
            </>
          ) : job ? (
            <Button size="sm" onClick={() => cancelSpeechDownload(model.id)}>
              Pause
            </Button>
          ) : ready ? (
            <>
              <RowAction icon="trash" label={`Delete ${model.label}`} danger className={hoverActions} onClick={() => setConfirm(true)} />
              {on ? null : (
                <Button size="sm" onClick={choose}>
                  Use
                </Button>
              )}
            </>
          ) : (
            <>
              {status === "partial" ? <RowAction icon="xmark" label="Discard download" disabled={removing} onClick={remove} /> : null}
              <Button size="sm" disabled={blocked || !speech.loaded} title={blocked ? "Another model is downloading" : undefined} onClick={() => download(model)}>
                <Symbol name="arrow.down.to.line" className="size-3" />
                {status === "partial" ? "Resume" : "Download"}
              </Button>
            </>
          )}
        </div>
      </div>
      {job || (status === "partial" && got > 0) ? (
        <div className="mt-2.5 flex items-center gap-3 pl-7">
          <div role="progressbar" aria-label={`${model.label} download`} aria-valuenow={Math.round(share)} aria-valuemin={0} aria-valuemax={100} className="h-1.5 flex-1 overflow-hidden rounded-full bg-ink/10">
            <div className={cn("h-full rounded-full transition-[width] duration-200", job ? "bg-accent" : "bg-ink/30")} style={{ width: `${share}%` }} />
          </div>
          <span className="shrink-0 text-[11px] text-muted tabular-nums">
            {[
              `${got ? speechSizeLabel(got) : "0 MB"} of ${speechSizeLabel(model.bytes)}`,
              job ? (speech.speed ? `${(speech.speed / 1048576).toFixed(1)} MB/s` : "Starting…") : "Paused",
              job ? timeLeft(model.bytes - got, speech.speed) : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
      ) : null}
    </div>
  );
}

const QUALITY: Record<MicQuality, { label: string; text: string; tone: string }> = {
  good: { label: "Good level", text: "Your microphone sounds clear.", tone: "text-ok" },
  quiet: { label: "Too quiet", text: "Move closer or raise the input volume in system settings.", tone: "text-warn" },
  loud: { label: "Too loud", text: "Move back a little or lower the input volume in system settings.", tone: "text-warn" },
  silent: { label: "No sound", text: "Nothing came through. Check that the right microphone is selected and not muted.", tone: "text-err" },
};

type TestResult = { clip: VoiceClip; url: string; quality: MicQuality; text?: string; took?: number; error?: string };

const TEST_MS = 20_000;

function MicCheck({ speech, canTranscribe }: { speech: SpeechState; canTranscribe: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [devices, setDevices] = useState<MicDevice[]>([]);
  const [hidden, setHidden] = useState(false);
  const [deviceId, setDeviceId] = useState(loadMicDevice);
  const [rec, setRec] = useState<VoiceRecording | null>(null);
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "working">("idle");
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const live = useRef<{ run: number; rec: VoiceRecording | null; audio: HTMLAudioElement | null }>({ run: 0, rec: null, audio: null });
  const elapsed = useElapsed(rec?.startedAt);

  const refresh = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const rows = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    setDevices(audioInputDevices(rows));
    setHidden(rows.some((row) => row.kind === "audioinput" && (!row.deviceId || !row.label)));
  }, []);

  useEffect(() => {
    void refresh();
    const media = navigator.mediaDevices;
    const onChange = () => void refresh();
    media?.addEventListener?.("devicechange", onChange);
    const s = live.current;
    return () => {
      media?.removeEventListener?.("devicechange", onChange);
      s.run++;
      s.rec?.cancel();
      s.audio?.pause();
    };
  }, [refresh]);

  const url = result?.url;
  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url);
  }, [url]);

  const stopAudio = () => {
    live.current.audio?.pause();
    live.current.audio = null;
    setPlaying(false);
  };

  const cancel = () => {
    const s = live.current;
    s.run++;
    s.rec?.cancel();
    s.rec = null;
    setRec(null);
    setPhase("idle");
  };
  useInnerEscape(ref, phase !== "idle", cancel);

  const finish = async () => {
    const s = live.current;
    if (!s.rec) return;
    const clip = s.rec.stop();
    s.rec = null;
    setRec(null);
    const run = s.run;
    const base: TestResult = { clip, url: URL.createObjectURL(clip.wav), quality: micQuality(clip.samples, clip.rate) };
    setResult(base);
    if (!canTranscribe || !clip.sound) return setPhase("idle");
    setPhase("working");
    const began = performance.now();
    try {
      const text = tidyDictation(await transcribeClip(clip.wav)).trim();
      if (s.run === run) setResult({ ...base, text, took: performance.now() - began });
    } catch (err) {
      if (s.run === run) setResult({ ...base, error: errorText(err) });
    }
    if (s.run === run) setPhase("idle");
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  const start = async (id = deviceId) => {
    const s = live.current;
    cancel();
    stopAudio();
    const run = s.run;
    setError("");
    setResult(null);
    setPhase("starting");
    try {
      const info = await api.microphoneInfo().catch(() => null);
      if (info && !info.ready) throw new Error("This build cannot use the microphone. Quit TwanAgent and open it again from a new build.");
      if (canTranscribe) prepareSpeech();
      const next = await startVoiceRecording({
        deviceId: id,
        clean: speech.prefs.noiseSuppression,
        autoStopMs: 2000,
        maxMs: TEST_MS,
        onEnd: () => void finishRef.current(),
      });
      if (s.run !== run) return next.cancel();
      s.rec = next;
      setRec(next);
      setPhase("recording");
      void refresh();
    } catch (err) {
      if (s.run !== run) return;
      setError(errorText(err));
      setPhase("idle");
    }
  };

  const unlock = async () => {
    try {
      const info = await api.microphoneInfo().catch(() => null);
      if (info && !info.ready) return;
      const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
      probe.getTracks().forEach((track) => track.stop());
      setError("");
      await refresh();
    } catch {
      setError("Allow microphone access for TwanAgent in your system settings.");
    }
  };

  const play = () => {
    if (!result) return;
    if (playing) return stopAudio();
    const audio = new Audio(result.url);
    live.current.audio = audio;
    audio.onended = () => setPlaying(false);
    setPlaying(true);
    void audio.play().catch(() => setPlaying(false));
  };

  const missing = Boolean(deviceId) && !hidden && !devices.some((d) => d.id === deviceId);
  const quality = result ? QUALITY[result.quality] : null;

  return (
    <Group title="Microphone">
      <Row title="Input device" text={missing ? "Your chosen microphone isn't connected, so the default is used." : hidden ? "Allow access to see your microphones by name." : undefined}>
        {hidden ? (
          <Button size="sm" onClick={() => void unlock()}>
            Show microphones
          </Button>
        ) : null}
        <div className="w-60">
          <OptionSelect
            flat
            label="Microphone"
            value={devices.some((d) => d.id === deviceId) ? deviceId : ""}
            options={[{ value: "", label: "System default" }, ...devices.map((d) => ({ value: d.id, label: d.label }))]}
            onValueChange={(next) => {
              setDeviceId(next);
              saveMicDevice(next);
              if (phase === "recording" || phase === "starting") void start(next);
            }}
          />
        </div>
      </Row>
      <Toggle
        title="Noise reduction"
        text="Filter out background noise and echo. Turn off for a studio microphone."
        checked={speech.prefs.noiseSuppression}
        onChange={(noiseSuppression) => saveVoicePrefs({ noiseSuppression })}
      />
      <div ref={ref} className="px-3.5 pt-1.5">
        <div className="rounded-[12px] bg-ink/[0.03] p-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label={phase === "recording" ? "Stop test" : "Start test"}
              disabled={phase === "starting" || phase === "working"}
              onClick={() => (phase === "recording" ? void finish() : void start())}
              className={cn(
                "flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full disabled:cursor-default",
                controlTransition,
                focusRing,
                phase === "recording" ? "bg-err text-white hover:opacity-90" : "bg-accent text-on-accent hover:bg-accent-hover disabled:opacity-60",
              )}
            >
              {phase === "working" || phase === "starting" ? (
                <span className="size-4 animate-spin rounded-full border-2 border-current/30 border-t-current" />
              ) : (
                <Symbol name={phase === "recording" ? "stop.fill" : "mic.fill"} className={phase === "recording" ? "size-3.5" : "size-[18px]"} />
              )}
            </button>
            {phase === "recording" ? (
              <>
                <VoiceWave recording={rec} height={32} className="flex-1 text-accent" />
                <span className="w-9 text-right text-[12px] text-muted tabular-nums">{clockLabel(elapsed)}</span>
              </>
            ) : (
              <div className="min-w-0 flex-1" role="status">
                <div className="text-[13px] font-medium text-ink">
                  {phase === "working" ? "Transcribing…" : phase === "starting" ? "Opening microphone…" : result ? "Test again" : canTranscribe ? "Try dictation" : "Test your microphone"}
                </div>
                <div className={detailClass}>
                  {phase === "working" ? "The first run can take a moment while the model loads." : "Say a sentence. Recording stops when you pause."}
                </div>
              </div>
            )}
            {result && phase === "idle" && result.clip.samples.length ? (
              <Button size="sm" onClick={play}>
                <Symbol name={playing ? "stop.fill" : "play.fill"} className="size-2.5" />
                {playing ? "Stop" : "Play back"}
              </Button>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="mt-3 mb-0 text-[12px] text-err">
              {error}
            </p>
          ) : null}
          {result && quality ? (
            <div className="mt-3 grid gap-2 border-t border-ink/[0.07] pt-3" aria-live="polite">
              {result.text ? (
                <div className="flex items-start gap-2">
                  <p className="m-0 min-w-0 flex-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink select-text">{result.text}</p>
                  <CopyAction text={result.text} label="Copy text" />
                </div>
              ) : result.text === "" ? (
                <p className="m-0 text-[13px] text-muted">No words recognized. Try speaking a little more clearly.</p>
              ) : result.error ? (
                <p className="m-0 text-[12px] text-err">{result.error}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted">
                <span className={cn("flex items-center gap-1.5 font-medium", quality.tone)}>
                  <span className="size-1.5 rounded-full bg-current" />
                  {quality.label}
                </span>
                <span className="min-w-0 flex-1">{quality.text}</span>
                {result.took != null ? (
                  <span className="tabular-nums">
                    {(result.clip.ms / 1000).toFixed(1)}s of audio in {(result.took / 1000).toFixed(1)}s
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </Group>
  );
}
