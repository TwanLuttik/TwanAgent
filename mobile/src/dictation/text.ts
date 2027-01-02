// Adapted from the desktop's speech.ts and speech-stream.ts.

export const TRANSCRIPT_CAP = 12000;
export const MAX_DICTATION_MS = 5 * 60000;

export type Preview = { settled: string; pending: string };
export type TranscriptInsert = { text: string; cursor: number };

/** "1:05" */
export function clockLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const cleanTranscript = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, TRANSCRIPT_CAP);

const isUnspaced = (c: string) => /[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/.test(c);

/** Joins two stretches of speech. */
export function joinSpeech(a: string, b: string): string {
  const x = a.trim();
  const y = b.trim();
  if (!x || !y) return x || y;
  return isUnspaced(x.slice(-1)) || /^[.,;:!?]/.test(y) ? x + y : `${x} ${y}`;
}

export const previewText = (p: Preview) => joinSpeech(p.settled, p.pending);

/** The newest words of a preview, cut at a word. */
export function previewTail({ settled, pending }: Preview, max = 220): Preview {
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

/** Puts dictated text in place of the selection, with a space where one is missing. */
export function insertTranscript(draft: string, start: number, end: number, text: string): TranscriptInsert {
  const from = clamp(draft, Math.min(start, end));
  const to = clamp(draft, Math.max(start, end));
  const cleaned = keepLines(text);
  if (!cleaned) return { text: draft, cursor: from };
  const before = draft.slice(0, from);
  const prev = before.slice(-1);
  const next = draft.slice(to, to + 1);
  const lead = prev && !cleaned.startsWith("\n") && !/[\s([{"'“‘/@#`\-–—]/.test(prev) && !isUnspaced(prev) ? " " : "";
  const trail = /^[\s.,;:!?)\]}”’]/.test(next) || cleaned.endsWith("\n") || isUnspaced(cleaned.slice(-1)) ? "" : " ";
  const chunk = `${lead}${cleaned}${trail}`;
  return { text: `${before}${chunk}${draft.slice(to)}`, cursor: before.length + chunk.length };
}

function keepLines(text: string): string {
  if (!text.includes("\n")) return cleanTranscript(text);
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(cleanTranscript)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .slice(0, TRANSCRIPT_CAP);
}

function clamp(draft: string, offset: number) {
  if (!Number.isFinite(offset) || offset < 0) return 0;
  return Math.min(draft.length, Math.floor(offset));
}

const bare = (t: string) => t.toLowerCase().replace(/[\s.,!?;:…]+/g, " ").trim();

/**
 * Collects the pieces a recognizer reports into one transcript. Each piece is the
 * whole of the current stretch of speech; a final piece closes that stretch.
 */
export class Transcript {
  settled = "";
  pending = "";
  private last = "";
  private repeats: boolean;

  /** `repeats` for recognizers that may report a closed stretch again. */
  constructor(repeats = false) {
    this.repeats = repeats;
  }

  add(raw: string, final: boolean) {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!text) {
      // An empty close keeps what was heard.
      if (final) this.close();
      return;
    }
    // Some recognizers repeat the stretch they just closed.
    if (this.repeats && this.last && !this.pending) {
      const was = bare(this.last);
      const now = bare(text);
      if (now === was) return;
      if (was.split(" ").length >= 3 && now.startsWith(`${was} `)) {
        this.settled = joinSpeech(this.settled.slice(0, this.settled.length - this.last.length), text);
        this.last = text;
        return;
      }
    }
    this.last = "";
    this.pending = text;
    if (final) this.close();
  }

  close() {
    if (!this.pending) return;
    this.settled = joinSpeech(this.settled, this.pending);
    this.last = this.pending;
    this.pending = "";
  }

  /** A new recognition run starts. Nothing it says repeats the old one. */
  restart() {
    this.close();
    this.last = "";
  }

  get preview(): Preview {
    return { settled: this.settled, pending: this.pending };
  }
}
