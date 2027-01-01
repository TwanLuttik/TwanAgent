import { DEFAULT_DICTATION_SHORTCUT, parseShortcut, type Shortcut } from "./hotkeys.ts";

export type SpeechModelStatus = "missing" | "partial" | "ready";

/** One row of the catalog the backend owns. Rows come in the order a missing choice falls back through. */
export type SpeechModelInfo = {
  id: string;
  label: string;
  note: string;
  file: string;
  bytes: number;
  english: boolean;
  /** Language codes, or `*` for nearly any. */
  languages: string[];
  /** False when the model always hears the language itself. */
  picks_language: boolean;
  translate: boolean;
  /** Shows words while the user talks. */
  streams: boolean;
  /** 1 to 3. */
  speed: number;
  accuracy: number;
  recommended: boolean;
  status: SpeechModelStatus;
  stored?: number;
};

export type SpeechModel = SpeechModelInfo;

export const TRANSCRIPT_CAP = 12_000;
/** The recorder stops here. The backend allows a little more. */
export const MAX_DICTATION_MS = 5 * 60_000;

/** The model dictation will use. Mirrors the backend, which falls back to another downloaded one. */
export function activeSpeechModel(chosen: string, rows: readonly SpeechModelInfo[]): SpeechModelInfo | null {
  const ready = rows.filter((row) => row.status === "ready");
  return ready.find((row) => row.id === chosen) ?? ready[0] ?? null;
}

export function speaksLanguage(model: Pick<SpeechModelInfo, "languages">, code: string): boolean {
  return model.languages.includes("*") || model.languages.includes(code);
}

/** The model to suggest for the language this computer uses. */
export function suggestedSpeechModel(rows: readonly SpeechModelInfo[], locale: string): SpeechModelInfo | null {
  const code = (locale || "en").toLowerCase().split("-")[0]!;
  const fits = rows.filter((row) => (code === "en" ? row.english : !row.english && speaksLanguage(row, code)));
  return fits.find((row) => row.recommended) ?? fits[0] ?? rows[0] ?? null;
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

export function speechLanguagesFor(model: SpeechModelInfo): { value: string; label: string }[] {
  return SPEECH_LANGUAGES.filter((row) => row.value === "auto" || speaksLanguage(model, row.value));
}

/** The language a model is told to expect, or "auto". */
export function speechLanguageFor(model: SpeechModelInfo, chosen: string): string {
  if (model.english) return "en";
  return model.picks_language && chosen !== "auto" && speaksLanguage(model, chosen) ? chosen : "auto";
}

/** How dictation behaves in the composer. */
export type VoicePrefs = {
  /** Seconds of quiet after speaking that end a recording. 0 waits for the user. */
  autoStop: number;
  autoSend: boolean;
  noiseSuppression: boolean;
  shortcut: boolean;
  keys: Shortcut;
  /** Show words while talking. */
  livePreview: boolean;
  /** Recognize names from the open project. */
  projectWords: boolean;
  /** Write "github" as "GitHub". */
  techWords: boolean;
  /** "new line" and "new paragraph" break the line. */
  spokenFormatting: boolean;
  removeFillers: boolean;
  /** Send the text to the chat's model for a tidy-up. */
  rewrite: boolean;
  history: boolean;
  /** Attach the transcript of a dropped recording. */
  transcribeDrops: boolean;
};

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  autoStop: 0,
  autoSend: false,
  noiseSuppression: true,
  shortcut: true,
  keys: DEFAULT_DICTATION_SHORTCUT,
  livePreview: true,
  projectWords: true,
  techWords: true,
  spokenFormatting: true,
  removeFillers: false,
  rewrite: false,
  history: true,
  transcribeDrops: true,
};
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
  const prefs = { ...DEFAULT_VOICE_PREFS };
  for (const key of Object.keys(prefs) as (keyof VoicePrefs)[]) {
    if (typeof prefs[key] === "boolean" && typeof saved[key] === "boolean") {
      (prefs as Record<string, unknown>)[key] = saved[key];
    }
  }
  prefs.autoStop = AUTO_STOP_CHOICES.includes(saved.autoStop as number) ? (saved.autoStop as number) : 0;
  prefs.keys = parseShortcut(saved.keys);
  return prefs;
}

/** "1:05" */
export function clockLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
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
  const cleaned = keepLines(text);
  if (!cleaned) return { text: draft, cursor: from };
  const before = draft.slice(0, from);
  const prev = before.slice(-1);
  const nextChar = draft.slice(to, to + 1);
  const lead = prev && !cleaned.startsWith("\n") && !/[\s([{"'“‘/@#`\-–—]/.test(prev) && !isUnspaced(prev) ? " " : "";
  const trail = /^[\s.,;:!?)\]}”’]/.test(nextChar) || cleaned.endsWith("\n") || isUnspaced(cleaned.slice(-1)) ? "" : " ";
  const chunk = `${lead}${cleaned}${trail}`;
  const next = `${before}${chunk}${draft.slice(to)}`;
  return { text: next, cursor: before.length + chunk.length };
}

/** `cleanTranscript` that keeps the line breaks cleanup or a rewrite put in. */
function keepLines(text: string): string {
  if (!text.includes("\n")) return cleanTranscript(text);
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      const indent = /^[ \t]*/.exec(line)![0];
      const body = cleanTranscript(line);
      return body ? indent + body : "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return lines.slice(0, TRANSCRIPT_CAP);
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
