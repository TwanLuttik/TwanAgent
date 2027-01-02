import type { Preview } from "./text.ts";

export type SpeechError = "denied" | "restricted" | "unavailable" | "language" | "network" | "microphone" | "busy" | "interrupted" | "silence" | "failed";

export type Permission = { granted: true; asked: boolean } | { granted: false; error: "denied" | "restricted" | "unavailable" };

export type ListenOptions = { locale: string; hints: string[] };

export type ListenEvents = {
  /** The microphone is open. `onDevice` is null when unknown. */
  started(onDevice: boolean | null): void;
  /** Loudness from 0 to 1. */
  level(level: number): void;
  /** Everything heard in this run so far. */
  heard(preview: Preview): void;
  /** The run is over. Called once, unless it was cancelled. */
  ended(error?: SpeechError): void;
};

export type Listening = {
  /** Close the microphone and deliver the last words. */
  stop(): void;
  /** Close the microphone now. No more events follow. */
  cancel(): void;
};

/** One way of turning speech into text. */
export interface SpeechEngine {
  /** Asks for access when needed. */
  permission(): Promise<Permission>;
  /** Locales it understands. Empty when it won't say. */
  locales(): Promise<string[]>;
  listen(options: ListenOptions, events: ListenEvents): Listening;
}

export const ERRORS: Record<SpeechError, string> = {
  denied: "Allow the microphone and speech recognition in Settings to dictate.",
  restricted: "Speech recognition is restricted on this phone.",
  unavailable: "Speech recognition isn't available right now. Check that dictation is turned on in your phone's settings.",
  language: "This phone can't recognize that language. Pick another one.",
  network: "This language needs an internet connection to be recognized.",
  microphone: "The microphone isn't available. Another app or a call may be using it.",
  busy: "Speech recognition is busy. Try again in a moment.",
  interrupted: "Dictation was interrupted.",
  silence: "Didn't catch that. Try speaking again.",
  failed: "Dictation stopped unexpectedly. Try again.",
};
