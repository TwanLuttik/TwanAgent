import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import type { SpeechModelInfo, SpeechModelStatus } from "../speech";

export type { SpeechModelInfo, SpeechModelStatus };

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

export function transcribe(bytesBase64: string, filename: string, context: string[] = []): Promise<string> {
  return invoke("transcribe", {
    bytesBase64,
    bytes_base64: bytesBase64,
    filename,
    context,
  });
}

export type SpeechPreviewEvent = { id: string; settled: string; pending: string };
export type SpeechFileEvent = { id: string; done_ms: number; total_ms: number };
export type FileTranscript = { text: string; duration_ms: number };
export type DictationRow = { id: number; text: string; raw: string; created_ms: number };
export type RewriteTarget = { model: string; effort: string; account: string; workspace: string; conversation: string };

export function speechStreamStart(id: string, context: string[]): Promise<void> {
  return invoke("speech_stream_start", { id, context });
}

export function speechStreamPush(body: Uint8Array): Promise<void> {
  return invoke("speech_stream_push", body);
}

export function speechStreamFinish(id: string): Promise<{ text: string; language: string }> {
  return invoke("speech_stream_finish", { id });
}

export function speechStreamCancel(id: string): Promise<void> {
  return invoke("speech_stream_cancel", { id });
}

export function onSpeechPreview(fn: (event: SpeechPreviewEvent) => void): Promise<UnlistenFn> {
  return listen<SpeechPreviewEvent>("speech-preview", (ev) => fn(ev.payload));
}

export function speechTranscribeFile(id: string, path: string): Promise<FileTranscript> {
  return invoke("speech_transcribe_file", { id, path });
}

export function onSpeechFile(fn: (event: SpeechFileEvent) => void): Promise<UnlistenFn> {
  return listen<SpeechFileEvent>("speech-file", (ev) => fn(ev.payload));
}

/** Stops a file transcription or a rewrite. */
export function speechCancel(id: string): Promise<void> {
  return invoke("speech_cancel", { id });
}

export function speechRewrite(id: string, text: string, context: string[], target: RewriteTarget): Promise<string> {
  return invoke("speech_rewrite", { id, text, context, target });
}

export function speechHistory(): Promise<DictationRow[]> {
  return invoke("speech_history");
}

export function speechHistoryAdd(text: string, raw: string): Promise<void> {
  return invoke("speech_history_add", { text, raw });
}

/** Without an id, clears everything. */
export function speechHistoryRemove(id?: number): Promise<void> {
  return invoke("speech_history_remove", { id: id ?? null });
}

/** A data URL, or null when the user cancelled. */
export function speechScreenshot(): Promise<string | null> {
  return invoke("speech_screenshot");
}

export function speechFindHex(): Promise<string | null> {
  return invoke("speech_find_hex");
}
