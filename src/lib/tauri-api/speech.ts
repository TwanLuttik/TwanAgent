import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type SpeechModelStatus = "missing" | "partial" | "ready";

export type SpeechModelInfo = {
  id: string;
  label: string;
  file: string;
  bytes: number;
  english: boolean;
  status: SpeechModelStatus;
  stored?: number;
};

export type SpeechDownloadEvent = {
  id: string;
  received: number;
  total: number;
  done: boolean;
};

export type MicrophoneInfo = {
  ready: boolean;
  exe: string;
  reason: string;
};

export function microphoneInfo(): Promise<MicrophoneInfo> {
  return invoke("microphone_info");
}

export function microphoneReady(): Promise<boolean> {
  return invoke("microphone_ready");
}

export function speechModels(): Promise<SpeechModelInfo[]> {
  return invoke("speech_models");
}

export function speechDownload(id: string): Promise<SpeechModelInfo> {
  return invoke("speech_download", { id });
}

export function speechCancelDownload(id: string): Promise<void> {
  return invoke("speech_cancel_download", { id });
}

export function speechRemove(id: string): Promise<SpeechModelInfo> {
  return invoke("speech_remove", { id });
}

/** Loads the model ahead of the first transcription. */
export function speechPrepare(): Promise<void> {
  return invoke("speech_prepare");
}

export function onSpeechDownload(fn: (event: SpeechDownloadEvent) => void): Promise<UnlistenFn> {
  return listen<SpeechDownloadEvent>("speech-download", (ev) => fn(ev.payload));
}

export function transcribe(bytesBase64: string, filename: string): Promise<string> {
  return invoke("transcribe", {
    bytesBase64,
    bytes_base64: bytesBase64,
    filename,
  });
}
