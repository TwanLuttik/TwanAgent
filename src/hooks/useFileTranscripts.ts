import { useSyncExternalStore } from "react";
import { activeSpeechModel } from "../lib/speech";
import { isRecordingPath } from "../lib/speech-stream";
import * as api from "../lib/tauri";
import { loadSpeech, speechState } from "./useSpeech";

export type FileJob = { id: string; owner: string; name: string; doneMs: number; totalMs: number };

let jobs: FileJob[] = [];
const listeners = new Set<() => void>();
const cancelled = new Set<string>();
let listening = false;

function set(next: FileJob[]) {
  jobs = next;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const read = () => jobs;

/** Recordings being transcribed for one composer. */
export function useFileTranscripts(owner: string): FileJob[] {
  return useSyncExternalStore(subscribe, read, read).filter((job) => job.owner === owner);
}

/** Whether a dropped file should become a transcript. */
export async function transcribesDrop(path: string): Promise<boolean> {
  if (!isRecordingPath(path) || !speechState().prefs.transcribeDrops) return false;
  await loadSpeech();
  const { modelId, rows } = speechState();
  return activeSpeechModel(modelId, rows) != null;
}

/** The transcript of a recording, or null when the user cancelled. */
export async function transcribeFile(path: string, owner: string): Promise<string | null> {
  if (!listening) {
    listening = true;
    void api
      .onSpeechFile((event) => set(jobs.map((job) => (job.id === event.id ? { ...job, doneMs: event.done_ms, totalMs: event.total_ms } : job))))
      .catch(() => {
        listening = false;
      });
  }
  const id = crypto.randomUUID();
  const name = path.split(/[\\/]/).pop() || path;
  set([...jobs, { id, owner, name, doneMs: 0, totalMs: 0 }]);
  try {
    const { text } = await api.speechTranscribeFile(id, path);
    return cancelled.has(id) ? null : text;
  } catch (err) {
    if (cancelled.has(id)) return null;
    throw err;
  } finally {
    cancelled.delete(id);
    set(jobs.filter((job) => job.id !== id));
  }
}

export function cancelFileTranscript(id: string) {
  cancelled.add(id);
  set(jobs.filter((job) => job.id !== id));
  void api.speechCancel(id).catch(() => undefined);
}

export function fileProgress({ doneMs, totalMs }: FileJob): number | null {
  return totalMs > 0 ? Math.min(100, Math.round((doneMs / totalMs) * 100)) : null;
}
