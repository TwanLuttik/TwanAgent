/** Sends a recording to the backend while it is still going. */

import { encodePush } from "./voice-audio.ts";

export type Heard = { text: string; language: string };
export type Preview = { settled: string; pending: string };

export type StreamTransport = {
  start: (id: string) => Promise<void>;
  push: (body: Uint8Array) => Promise<void>;
  finish: (id: string) => Promise<Heard>;
  cancel: (id: string) => Promise<void>;
};

export type LiveStream = {
  push: (samples: Float32Array) => void;
  /** The transcript, or null when the stream broke and the whole clip is needed. */
  finish: () => Promise<Heard | null>;
  cancel: () => void;
};

export function openLiveStream(id: string, transport: StreamTransport): LiveStream {
  let failed = false;
  let closed = false;
  let waiting: Float32Array[] = [];
  const guard = (work: Promise<unknown>) =>
    work.then(
      () => undefined,
      () => {
        failed = true;
      },
    );
  let queue = guard(Promise.resolve().then(() => transport.start(id)));
  let queued = false;

  const send = () => {
    queued = false;
    if (failed || closed || !waiting.length) return Promise.resolve();
    // Audio that piled up behind a slow call goes out together.
    const all = new Float32Array(waiting.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of waiting) {
      all.set(chunk, at);
      at += chunk.length;
    }
    waiting = [];
    return guard(transport.push(encodePush(id, all)));
  };

  return {
    push(samples) {
      if (failed || closed) return;
      waiting.push(samples);
      if (queued) return;
      queued = true;
      queue = queue.then(send);
    },
    async finish() {
      await queue;
      if (closed) return null;
      if (failed) {
        void transport.cancel(id).catch(() => undefined);
        return null;
      }
      try {
        return await transport.finish(id);
      } catch {
        void transport.cancel(id).catch(() => undefined);
        return null;
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      waiting = [];
      void transport.cancel(id).catch(() => undefined);
      // A start still on its way would outlive the first cancel.
      void queue.then(() => transport.cancel(id)).catch(() => undefined);
    },
  };
}

/** The newest words of a preview, cut at a word. */
export function previewTail({ settled, pending }: Preview, max = 280): Preview {
  const a = settled.trim();
  const b = pending.trim();
  const extra = a.length + b.length - max;
  if (extra <= 0) return { settled: a, pending: b };
  const cut = (text: string, n: number) => {
    const rest = text.slice(n);
    const space = rest.indexOf(" ");
    return `…${space >= 0 && space < 30 ? rest.slice(space + 1) : rest}`;
  };
  return extra < a.length ? { settled: cut(a, extra), pending: b } : { settled: "", pending: cut(b, extra - a.length) };
}

const AUDIO = /\.(?:wav|mp3|ogg|oga|flac|m4a|aac)$/i;
const VIDEO = /\.(?:mp4|m4v|mov)$/i;

export const RECORDING_EXTENSIONS = ["wav", "mp3", "ogg", "oga", "flac", "m4a", "aac", "mp4", "m4v", "mov"];

export function isRecordingPath(path: string): boolean {
  const name = path.trim();
  return AUDIO.test(name) || VIDEO.test(name);
}

export function transcriptName(path: string): string {
  const base = path.trim().split(/[\\/]/).pop() ?? "";
  return `${base.replace(/\.[^.]+$/, "") || "recording"} transcript.txt`;
}
