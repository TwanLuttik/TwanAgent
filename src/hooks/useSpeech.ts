import { useEffect, useSyncExternalStore } from "react";
import { fileToBase64 } from "../lib/image";
import {
  activeSpeechModel,
  cleanTranscript,
  DEFAULT_SPEECH_MODEL,
  normalizeSpeechModel,
  parseVoicePrefs,
  speechDownloadIdle,
  speechDownloadProgress,
  speechDownloadStart,
  speechModel,
  VOICE_PREFS_KEY,
  type SpeechDownload,
  type SpeechModelInfo,
  type VoicePrefs,
} from "../lib/speech";
import * as api from "../lib/tauri";

/** Voice settings and the model download. Kept outside React so a download outlives the settings page. */
export type SpeechState = {
  loaded: boolean;
  modelId: string;
  rows: SpeechModelInfo[];
  download: SpeechDownload;
  /** Bytes per second of the running download. */
  speed: number;
  language: string;
  translate: boolean;
  vocabulary: string;
  prefs: VoicePrefs;
};

function readPrefs(): VoicePrefs {
  try {
    return parseVoicePrefs(localStorage.getItem(VOICE_PREFS_KEY));
  } catch {
    return parseVoicePrefs(null);
  }
}

let state: SpeechState = {
  loaded: false,
  modelId: DEFAULT_SPEECH_MODEL,
  rows: [],
  download: speechDownloadIdle(),
  speed: 0,
  language: "auto",
  translate: false,
  vocabulary: "",
  prefs: readPrefs(),
};
const listeners = new Set<() => void>();
let started: Promise<void> | null = null;
let cancelled = "";
let mark = { at: 0, bytes: 0 };

function set(patch: Partial<SpeechState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function speechState(): SpeechState {
  return state;
}

export function refreshSpeech(): Promise<void> {
  return api
    .speechModels()
    .then((rows) => set({ rows: Array.isArray(rows) ? rows : [], loaded: true }))
    .catch(() => set({ loaded: true }));
}

const setting = (key: string) => api.getAppSetting(key).then((value) => value ?? "", () => "");

export function loadSpeech(): Promise<void> {
  started ??= (async () => {
    void api
      .onSpeechDownload((event) => {
        const download = speechDownloadProgress(state.download, event);
        if (download === state.download) return;
        let speed = state.speed;
        const now = Date.now();
        if (!mark.at || event.received < mark.bytes) mark = { at: now, bytes: event.received };
        else if (now - mark.at >= 700) {
          const rate = ((event.received - mark.bytes) * 1000) / (now - mark.at);
          speed = speed ? speed * 0.6 + rate * 0.4 : rate;
          mark = { at: now, bytes: event.received };
        }
        set({ download, speed: download.phase === "idle" ? 0 : speed });
        if (event.done) void refreshSpeech();
      })
      .catch(() => undefined);
    const [model, language, translate, vocabulary] = await Promise.all([
      setting("speech.model"),
      setting("speech.language"),
      setting("speech.translate"),
      setting("speech.vocabulary"),
      refreshSpeech(),
    ]);
    set({ modelId: normalizeSpeechModel(model), language: language || "auto", translate: translate === "on", vocabulary });
  })();
  return started;
}

export function useSpeech(): SpeechState {
  useEffect(() => {
    void loadSpeech();
  }, []);
  return useSyncExternalStore(subscribe, speechState, speechState);
}

export function pickSpeechModel(id: string): Promise<unknown> {
  const modelId = normalizeSpeechModel(id);
  set({ modelId });
  return api.setAppSetting("speech.model", modelId);
}

export function saveSpeechOption(patch: Partial<Pick<SpeechState, "language" | "translate" | "vocabulary">>): Promise<unknown> {
  set(patch);
  const writes: Promise<unknown>[] = [];
  if (patch.language !== undefined) writes.push(api.setAppSetting("speech.language", patch.language));
  if (patch.translate !== undefined) writes.push(api.setAppSetting("speech.translate", patch.translate ? "on" : "off"));
  if (patch.vocabulary !== undefined) writes.push(api.setAppSetting("speech.vocabulary", patch.vocabulary));
  return Promise.all(writes);
}

export function saveVoicePrefs(patch: Partial<VoicePrefs>) {
  const prefs = { ...state.prefs, ...patch };
  set({ prefs });
  try {
    localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // The choice still holds until the app quits.
  }
}

function putRow(row: SpeechModelInfo) {
  set({ rows: state.rows.map((item) => (item.id === row.id ? row : item)) });
}

/** Downloads a model and switches to it. Resolves false when the download was stopped. */
export async function downloadSpeech(id: string): Promise<boolean> {
  if (state.download.phase === "downloading") return false;
  const model = speechModel(id);
  const stored = state.rows.find((row) => row.id === model.id)?.stored ?? 0;
  cancelled = "";
  mark = { at: 0, bytes: 0 };
  set({ download: speechDownloadProgress(speechDownloadStart(model.id, model.bytes), { id: model.id, received: stored, total: model.bytes, done: false }), speed: 0 });
  try {
    putRow(await api.speechDownload(model.id));
    await pickSpeechModel(model.id);
    return true;
  } catch (err) {
    if (cancelled === model.id) return false;
    throw err;
  } finally {
    set({ download: speechDownloadIdle(), speed: 0 });
    void refreshSpeech();
  }
}

export function cancelSpeechDownload(id: string) {
  cancelled = id;
  void api.speechCancelDownload(id).catch(() => undefined);
}

export async function removeSpeech(id: string) {
  putRow(await api.speechRemove(id));
  const next = activeSpeechModel(state.modelId, state.rows);
  if (next && next.id !== state.modelId) await pickSpeechModel(next.id);
}

/** False only when it is certain that no model is installed. */
export async function speechReady(): Promise<boolean> {
  await loadSpeech();
  if (activeSpeechModel(state.modelId, state.rows)) return true;
  await refreshSpeech();
  return !state.rows.length || activeSpeechModel(state.modelId, state.rows) != null;
}

export function prepareSpeech() {
  void api.speechPrepare().catch(() => undefined);
}

export async function transcribeClip(wav: Blob): Promise<string> {
  return cleanTranscript(await api.transcribe(await fileToBase64(wav), "dictation.wav"));
}
