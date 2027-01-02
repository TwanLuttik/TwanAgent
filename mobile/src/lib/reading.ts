// Cuts a parsed document into pieces a list can draw lazily.
import { spanText, type Block, type Span } from "./markdown.ts";

const size = (spans: readonly Span[]) => spans.reduce((n, s) => n + s.text.length + 4, 0);

function weight(b: Block): number {
  switch (b.t) {
    case "p": case "h": case "li": return 60 + size(b.spans);
    case "code": return 120 + b.text.length;
    case "quote": return 80 + b.blocks.reduce((n, x) => n + weight(x), 0);
    case "table": return 120 + b.rows.reduce((n, r) => n + 60 + r.reduce((k, c) => k + size(c), 0), 0);
    default: return 120;
  }
}

const CODE_LINES = 60;
const TABLE_ROWS = 24;
const PARA = 4000;

function splitSpans(spans: Span[]): Span[][] {
  const out: Span[][] = [];
  let cur: Span[] = [];
  let n = 0;
  for (const sp of spans) {
    let text = sp.text;
    while (!sp.code && !sp.href && !sp.doc && n + text.length > PARA) {
      const room = Math.max(400, PARA - n);
      if (text.length <= room) break;
      let cut = text.lastIndexOf(" ", room);
      if (cut < room / 2) cut = room;
      cur.push({ ...sp, text: text.slice(0, cut) });
      out.push(cur);
      cur = [];
      n = 0;
      text = text.slice(cut).trimStart();
    }
    if (n > PARA) {
      out.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(text === sp.text ? sp : { ...sp, text });
    n += text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Breaks up oversized blocks. */
export function tame(blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    if (b.t === "code" && b.text.length > 1500) {
      const lines = b.text.split("\n");
      let part: string[] = [];
      let n = 0;
      for (const l of lines) {
        for (let i = 0; i === 0 || i < l.length; i += 3000) {
          const bit = l.slice(i, i + 3000);
          if (part.length && (part.length >= CODE_LINES || n + bit.length > 5000)) {
            out.push({ ...b, text: part.join("\n") });
            part = [];
            n = 0;
          }
          part.push(bit);
          n += bit.length + 1;
        }
      }
      out.push({ ...b, text: part.join("\n") });
    } else if (b.t === "table" && b.rows.length > TABLE_ROWS + 8) {
      for (let i = 1; i < b.rows.length; i += TABLE_ROWS) out.push({ ...b, rows: [b.rows[0], ...b.rows.slice(i, i + TABLE_ROWS)] });
    } else if (b.t === "p" && size(b.spans) > PARA * 1.5) {
      for (const spans of splitSpans(b.spans)) out.push({ ...b, spans });
    } else out.push(b);
  }
  return out;
}

export type Chunk = { key: string; blocks: Block[]; /** The block just before, for spacing. */ prev?: Block };

/** Groups blocks so each list cell holds a modest amount. */
export function chunk(blocks: readonly Block[], budget = 1400): Chunk[] {
  const out: Chunk[] = [];
  let cur: Block[] = [];
  let n = 0;
  let prev: Block | undefined;
  for (const b of tame(blocks)) {
    // Headings start a cell when they can, so jumping to one lands on it.
    if (cur.length && (n > budget || (b.t === "h" && b.level <= 3 && n > budget / 5))) {
      out.push({ key: String(out.length), blocks: cur, prev });
      prev = cur[cur.length - 1];
      cur = [];
      n = 0;
    }
    cur.push(b);
    n += weight(b);
  }
  if (cur.length) out.push({ key: String(out.length), blocks: cur, prev });
  return out;
}

const holds = (b: Block, id: string): boolean => (b.t === "h" ? b.id === id : b.t === "quote" ? b.blocks.some((x) => holds(x, id)) : false);

/** The cell holding a heading, or -1. */
export function findAnchor(chunks: readonly Chunk[], anchor: string): number {
  const id = anchor.toLowerCase();
  return chunks.findIndex((c) => c.blocks.some((b) => holds(b, id)));
}

export type SourceChunk = { key: string; first: number; lines: string[] };
export function sourceChunks(text: string, per = 40): SourceChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  const out: SourceChunk[] = [];
  let cur: string[] = [];
  let first = 1;
  let n = 0;
  lines.forEach((l, i) => {
    cur.push(l.length > 6000 ? `${l.slice(0, 6000)}…` : l);
    n += Math.min(l.length, 6000) + 20;
    if (cur.length >= per || n > 4000) {
      out.push({ key: String(first), first, lines: cur });
      first = i + 2;
      cur = [];
      n = 0;
    }
  });
  if (cur.length) out.push({ key: String(first), first, lines: cur });
  return out;
}

/** Rough width of text in ems. */
function ems(t: string): number {
  let n = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    n += c > 0x2e7f ? 1 : c >= 65 && c <= 90 ? 0.7 : c === 109 || c === 119 ? 0.85 : c === 105 || c === 108 || c === 116 || c === 32 || c === 46 ? 0.32 : 0.56;
  }
  return n;
}

/** Column widths for a table, stretched to fill `room` when narrower. */
export function columns(rows: readonly Span[][][], room: number, font = 14): number[] {
  const count = Math.max(0, ...rows.map((r) => r.length));
  const pad = 28;
  const widths = Array.from({ length: count }, (_, c) => {
    let longest = 0;
    rows.slice(0, 60).forEach((r, i) => {
      const cell = r[c];
      if (!cell) return;
      const mono = cell.some((sp) => sp.code) ? 1.1 : i ? 1 : 1.06;
      for (const line of spanText(cell).split("\n")) longest = Math.max(longest, ems(line.slice(0, 80)) * mono);
    });
    return Math.round(Math.min(count > 3 ? 210 : 250, Math.max(56, longest * font + pad)));
  });
  const total = widths.reduce((a, b) => a + b, 0);
  if (!total || total >= room) return widths;
  const grown = widths.map((w) => Math.floor((w / total) * room));
  grown[grown.length - 1] += Math.floor(room) - grown.reduce((a, b) => a + b, 0);
  return grown;
}
