export type SpeechModel = {
  id: string;
  label: string;
  file: string;
  bytes: number;
  english: boolean;
};

export const SPEECH_MODELS: SpeechModel[] = [
  { id: "tiny.en", label: "Tiny English", file: "ggml-tiny.en.bin", bytes: 77_704_715, english: true },
  { id: "base.en", label: "Base English", file: "ggml-base.en.bin", bytes: 147_964_211, english: true },
  { id: "small.en", label: "Small English", file: "ggml-small.en.bin", bytes: 487_614_201, english: true },
  { id: "tiny", label: "Tiny multilingual", file: "ggml-tiny.bin", bytes: 77_691_713, english: false },
  { id: "base", label: "Base multilingual", file: "ggml-base.bin", bytes: 147_951_465, english: false },
  { id: "small", label: "Small multilingual", file: "ggml-small.bin", bytes: 487_601_967, english: false },
];

/** Speed and accuracy run from 1 to 3. */
export type SpeechTraits = { tier: string; note: string; speed: number; accuracy: number; recommended?: boolean };

const SPEECH_TRAITS: Record<string, SpeechTraits> = {
  "tiny.en": { tier: "Tiny", note: "Fastest. Fine for short notes.", speed: 3, accuracy: 1 },
  "base.en": { tier: "Base", note: "A good balance for everyday dictation.", speed: 2, accuracy: 2, recommended: true },
  "small.en": { tier: "Small", note: "Most accurate. Takes longer to transcribe.", speed: 1, accuracy: 3 },
  tiny: { tier: "Tiny", note: "Fastest, but often misses words.", speed: 3, accuracy: 1 },
  base: { tier: "Base", note: "Quick, with fair accuracy.", speed: 2, accuracy: 2 },
  small: { tier: "Small", note: "Best for languages other than English.", speed: 1, accuracy: 3, recommended: true },
};

export function speechTraits(id: string): SpeechTraits {
  return SPEECH_TRAITS[id] ?? { tier: id, note: "", speed: 1, accuracy: 1 };
}

export function speechNote(id: string): string {
  return SPEECH_TRAITS[id]?.note ?? "";
}

export const DEFAULT_SPEECH_MODEL = SPEECH_MODELS[0].id;
export const TRANSCRIPT_CAP = 12_000;
/** The recorder stops here. The backend allows a little more. */
export const MAX_DICTATION_MS = 5 * 60_000;

export type SpeechModelStatus = "missing" | "partial" | "ready";

export type SpeechModelInfo = SpeechModel & { status: SpeechModelStatus; stored?: number };

/** The model dictation will use. Mirrors the backend, which falls back to another downloaded one. */
export function activeSpeechModel(chosen: string, rows: readonly SpeechModelInfo[]): SpeechModel | null {
  const ready = (model: SpeechModel) => rows.some((row) => row.id === model.id && row.status === "ready");
  const picked = speechModel(chosen);
  return ready(picked) ? picked : ([...SPEECH_MODELS].reverse().find(ready) ?? null);
}

export const SPEECH_LANGUAGES: { value: string; label: string }[] = [
  { value: "auto", label: "Detect automatically" },
  ...[
    ["ar", "Arabic"], ["zh", "Chinese"], ["cs", "Czech"], ["da", "Danish"], ["nl", "Dutch"], ["en", "English"],
    ["fi", "Finnish"], ["fr", "French"], ["de", "German"], ["el", "Greek"], ["he", "Hebrew"], ["hi", "Hindi"],
    ["hu", "Hungarian"], ["id", "Indonesian"], ["it", "Italian"], ["ja", "Japanese"], ["ko", "Korean"],
    ["no", "Norwegian"], ["pl", "Polish"], ["pt", "Portuguese"], ["ro", "Romanian"], ["ru", "Russian"],
    ["es", "Spanish"], ["sv", "Swedish"], ["tr", "Turkish"], ["uk", "Ukrainian"], ["vi", "Vietnamese"],
  ].map(([value, label]) => ({ value: value!, label: label! })),
];

export function speechLanguageLabel(code: string): string {
  return SPEECH_LANGUAGES.find((row) => row.value === code)?.label ?? SPEECH_LANGUAGES[0]!.label;
}

/** How dictation behaves in the composer. */
export type VoicePrefs = {
  /** Seconds of quiet after speaking that end a recording. 0 waits for the user. */
  autoStop: number;
  autoSend: boolean;
  noiseSuppression: boolean;
  shortcut: boolean;
};

export const DEFAULT_VOICE_PREFS: VoicePrefs = { autoStop: 0, autoSend: false, noiseSuppression: true, shortcut: true };
export const VOICE_PREFS_KEY = "twanagent.voice";
export const AUTO_STOP_CHOICES = [0, 2, 3, 5];

export function parseVoicePrefs(raw: string | null | undefined): VoicePrefs {
  let saved: Partial<Record<keyof VoicePrefs, unknown>> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") saved = parsed;
  } catch {
    // Unreadable prefs fall back to the defaults.
  }
  const flag = (key: "autoSend" | "noiseSuppression" | "shortcut") =>
    typeof saved[key] === "boolean" ? (saved[key] as boolean) : DEFAULT_VOICE_PREFS[key];
  return {
    autoStop: AUTO_STOP_CHOICES.includes(saved.autoStop as number) ? (saved.autoStop as number) : 0,
    autoSend: flag("autoSend"),
    noiseSuppression: flag("noiseSuppression"),
    shortcut: flag("shortcut"),
  };
}

/** "1:05" */
export function clockLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function normalizeSpeechModel(id: string | null | undefined): string {
  const trimmed = id?.trim() ?? "";
  return SPEECH_MODELS.some((model) => model.id === trimmed) ? trimmed : DEFAULT_SPEECH_MODEL;
}

export function speechModel(id: string | null | undefined): SpeechModel {
  const next = normalizeSpeechModel(id);
  return SPEECH_MODELS.find((model) => model.id === next) ?? SPEECH_MODELS[0];
}

/** The download in flight. Idle has no model, so a second row cannot look busy. */
export type SpeechDownload =
  | { phase: "idle" }
  | { phase: "downloading"; id: string; received: number; total: number };

const SPEECH_DOWNLOAD_IDLE: SpeechDownload = { phase: "idle" };

export function speechDownloadIdle(): SpeechDownload {
  return SPEECH_DOWNLOAD_IDLE;
}

export function speechDownloadStart(id: string, total: number): SpeechDownload {
  return { phase: "downloading", id, received: 0, total };
}

/** A finished or foreign download must not clear the model that is still coming down. */
export function speechDownloadProgress(
  current: SpeechDownload,
  event: { id: string; received: number; total: number; done: boolean },
): SpeechDownload {
  if (current.phase === "downloading" && current.id !== event.id) return current;
  if (event.done) return SPEECH_DOWNLOAD_IDLE;
  return { phase: "downloading", id: event.id, received: event.received, total: event.total };
}

export function speechRowDownloading(download: SpeechDownload, modelId: string): boolean {
  return download.phase === "downloading" && download.id === modelId;
}

/** Views that still pass a boolean and a progress row. A missing id is idle, not every row. */
export function speechDownloadFrom(
  downloading: boolean,
  progress: { id?: string; received: number; total: number } | null | undefined,
): SpeechDownload {
  if (!downloading || !progress?.id) return SPEECH_DOWNLOAD_IDLE;
  return { phase: "downloading", id: progress.id, received: progress.received, total: progress.total };
}

export function speechSizeLabel(bytes: number): string {
  const mb = Math.max(1, Math.round(bytes / (1024 * 1024)));
  return `${mb} MB`;
}

export type TranscriptInsert = { text: string; cursor: number };

const BLANK_AUDIO = /^(?:\[BLANK_AUDIO\]|\(blank audio\))$/i;

export function cleanTranscript(text: string): string {
  const withoutMarks = text
    .replace(/\[[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3} --> [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!withoutMarks || BLANK_AUDIO.test(withoutMarks)) return "";
  return withoutMarks.slice(0, TRANSCRIPT_CAP);
}

export function insertTranscript(draft: string, start: number, end: number, text: string): TranscriptInsert {
  const from = clampOffset(draft, Math.min(start, end));
  const to = clampOffset(draft, Math.max(start, end));
  const cleaned = cleanTranscript(text);
  if (!cleaned) return { text: draft, cursor: from };
  const before = draft.slice(0, from);
  const prev = before.slice(-1);
  const nextChar = draft.slice(to, to + 1);
  const lead = prev && !/[\s([{"'“‘/@#`\-–—]/.test(prev) && !isUnspaced(prev) ? " " : "";
  const trail = /^[\s.,;:!?)\]}”’]/.test(nextChar) || isUnspaced(cleaned.slice(-1)) ? "" : " ";
  const chunk = `${lead}${cleaned}${trail}`;
  const next = `${before}${chunk}${draft.slice(to)}`;
  return { text: next, cursor: before.length + chunk.length };
}

function isUnspaced(char: string): boolean {
  return /[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/.test(char);
}

function clampOffset(draft: string, offset: number): number {
  if (!Number.isFinite(offset) || offset < 0) return 0;
  return Math.min(draft.length, Math.floor(offset));
}

export function dictationFilename(mime: string): string | null {
  const kind = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (kind === "audio/wav" || kind === "audio/wave" || kind === "audio/x-wav") return "dictation.wav";
  if (kind === "audio/mpeg" || kind === "audio/mp3") return "dictation.mp3";
  if (kind === "audio/ogg" || kind === "audio/opus") return "dictation.ogg";
  if (kind === "audio/mp4" || kind === "audio/m4a" || kind === "audio/aac" || kind === "audio/x-m4a") {
    return "dictation.m4a";
  }
  return null;
}

export function preferredRecorderMime(supported: (mime: string) => boolean): string {
  const choices = ["audio/wav", "audio/mp4", "audio/ogg"];
  return choices.find((mime) => supported(mime)) ?? "";
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const rate = Math.max(1, Math.round(sampleRate) || 1);
  const body = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(body);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }
  return new Blob([body], { type: "audio/wav" });
}

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}

export const MIC_DEVICE_KEY = "twanagent.micDevice";

export type MicDevice = { id: string; label: string };

export function loadMicDevice(): string {
  if (typeof localStorage === "undefined") return "";
  return localStorage.getItem(MIC_DEVICE_KEY) ?? "";
}

export function saveMicDevice(id: string): void {
  if (typeof localStorage === "undefined") return;
  if (id) localStorage.setItem(MIC_DEVICE_KEY, id);
  else localStorage.removeItem(MIC_DEVICE_KEY);
}

/** Audio inputs from `enumerateDevices`. Blank labels stay generic until permission is granted. */
export function audioInputDevices(rows: Array<{ kind: string; deviceId: string; label: string }>): MicDevice[] {
  return rows
    .filter((row) => row.kind === "audioinput" && row.deviceId)
    .map((row, index) => ({
      id: row.deviceId,
      label: row.label.trim() || `Microphone ${index + 1}`,
    }));
}

export function micAudioConstraints(deviceId: string, clean = true): MediaTrackConstraints {
  const audio: MediaTrackConstraints = {
    echoCancellation: clean,
    noiseSuppression: clean,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return audio;
}

export function micLevel(samples: ArrayLike<number>): number {
  return Math.max(0, Math.min(1, rms(samples) * 4));
}

/** Settings meter. Speech RMS is small, so quiet voice still fills a visible stretch of the bar. */
export function meterLevel(samples: ArrayLike<number>): number {
  const level = rms(samples);
  if (!Number.isFinite(level) || level <= 0.004) return 0;
  const shaped = Math.pow(Math.min(1, level / 0.045), 0.55);
  return Math.max(0, Math.min(1, shaped));
}

function rms(samples: ArrayLike<number>): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i] ?? 0;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples.length);
}

const VOICE_BARS = 12;

/** Bar heights from 0 to 1. The loudness sits in the middle and trails off to the sides. */
export function voiceBars(level: number): number[] {
  const loud = Math.max(0, Math.min(1, level));
  const mid = (VOICE_BARS - 1) / 2;
  return Array.from({ length: VOICE_BARS }, (_, index) => {
    const falloff = 1 - Math.abs(index - mid) / (mid + 0.35);
    return Math.max(0.14, Math.min(1, 0.14 + loud * falloff));
  });
}
