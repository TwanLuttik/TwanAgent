// Bakes the captain avatar's frames into PNG sprite sheets, so playing the loop
// only slides one image instead of redrawing hundreds of dither dots.
import { CAPTAIN_AVATAR_FRAMES, CAPTAIN_AVATAR_SIZE, captainAvatarFrame, captainAvatarInk, type CaptainAvatarColor } from "./avatar.ts";

const N = CAPTAIN_AVATAR_SIZE;
export const SHEET_COLS = 12;
export const SHEET_ROWS = Math.ceil(CAPTAIN_AVATAR_FRAMES / SHEET_COLS);

/** Pixels per side of one baked frame. Never above the screen's own pixels, which iOS would resample. */
export function spriteCell(size: number, ratio: number): number {
  const device = Math.floor(size * ratio);
  // Past this the sheet costs more memory than the extra sharpness is worth.
  const cap = device > 150 ? 128 : 112;
  return Math.max(N, Math.min(device, cap));
}

type Palette = { rgb: Uint8Array; index: Uint8Array };

const palettes = new Map<string, Palette>();

/** Index 0 is clear. Gradients share an ink between two neighbouring diagonals. */
function palette(color: CaptainAvatarColor): Palette {
  const key = `${color.from}|${color.to}`;
  const held = palettes.get(key);
  if (held) return held;
  const gradient = color.from.some((v, i) => v !== color.to[i]);
  const bands = gradient ? N : 1;
  const rgb = new Uint8Array((1 + bands * 5) * 3);
  for (let level = 1; level <= 5; level++) {
    for (let b = 0; b < bands; b++) {
      const ink = captainAvatarInk(color, b, b, level)!;
      rgb.set([ink[0], ink[1], ink[2]], (1 + (level - 1) * bands + b) * 3);
    }
  }
  const index = new Uint8Array(6 * N * N);
  for (let level = 1; level <= 5; level++) {
    for (let i = 0; i < N * N; i++) {
      const b = gradient ? Math.min(bands - 1, ((i % N) + Math.floor(i / N) + 1) >> 1) : 0;
      index[level * N * N + i] = 1 + (level - 1) * bands + b;
    }
  }
  const made = { rgb, index };
  palettes.set(key, made);
  return made;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc(bytes: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function put32(out: Uint8Array, at: number, v: number) {
  out[at] = v >>> 24;
  out[at + 1] = (v >>> 16) & 255;
  out[at + 2] = (v >>> 8) & 255;
  out[at + 3] = v & 255;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  put32(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  put32(out, data.length + 8, crc(out, 4, data.length + 8));
  return out;
}

// Deflate with its fixed Huffman codes. Upscaled pixel art only needs two kinds of repeat:
// the byte before, and the row above.
const reverse = (code: number, len: number) => {
  let r = 0;
  for (let i = 0; i < len; i++) r |= ((code >> i) & 1) << (len - 1 - i);
  return r;
};
const LIT_CODE = new Uint16Array(288);
const LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) {
  const [code, len] = s < 144 ? [0x30 + s, 8] : s < 256 ? [0x190 + s - 144, 9] : s < 280 ? [s - 256, 7] : [0xc0 + s - 280, 8];
  LIT_CODE[s] = reverse(code, len);
  LIT_LEN[s] = len;
}
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_SLOT = new Uint8Array(259);
for (let s = 0; s < LEN_BASE.length; s++) LEN_SLOT.fill(s, LEN_BASE[s]);
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];

type Dist = { code: number; extra: number; bits: number };
function dist(d: number): Dist {
  let s = DIST_BASE.length - 1;
  while (DIST_BASE[s] > d) s--;
  return { code: reverse(s, 5), extra: d - DIST_BASE[s], bits: s < 4 ? 0 : (s >> 1) - 1 };
}

class Deflater {
  out: Uint8Array;
  len = 0;
  acc = 0;
  held = 0;
  a = 1;
  b = 0;
  src: Uint8Array;
  stride: number;
  near = dist(1);
  up: Dist;

  constructor(src: Uint8Array, stride: number) {
    this.src = src;
    this.stride = stride;
    this.up = dist(stride);
    // Nine bits per literal at worst.
    this.out = new Uint8Array(Math.ceil(src.length * 1.15) + 64);
    this.out[this.len++] = 0x78;
    this.out[this.len++] = 0x01;
    this.put(0b011, 3);
  }

  put(v: number, n: number) {
    this.acc |= v << this.held;
    this.held += n;
    while (this.held >= 8) {
      this.out[this.len++] = this.acc & 255;
      this.acc >>>= 8;
      this.held -= 8;
    }
  }

  match(length: number, d: Dist) {
    const s = LEN_SLOT[length];
    this.put(LIT_CODE[257 + s], LIT_LEN[257 + s]);
    if (LEN_EXTRA[s]) this.put(length - LEN_BASE[s], LEN_EXTRA[s]);
    this.put(d.code, 5);
    if (d.bits) this.put(d.extra, d.bits);
  }

  run(i: number, d: number, end: number): number {
    if (i < d) return 0;
    const src = this.src;
    const max = Math.min(258, end - i);
    let n = 0;
    while (n < max && src[i + n] === src[i + n - d]) n++;
    return n;
  }

  /** Compresses the next stretch. Stretches must follow one another. */
  push(from: number, to: number) {
    const src = this.src;
    let a = this.a;
    let b = this.b;
    for (let i = from; i < to; ) {
      const stop = Math.min(to, i + 4096);
      for (; i < stop; i++) {
        a += src[i];
        b += a;
      }
      a %= 65521;
      b %= 65521;
    }
    this.a = a;
    this.b = b;
    for (let i = from; i < to; ) {
      const up = this.run(i, this.stride, to);
      const near = up === 258 ? 0 : this.run(i, 1, to);
      const best = up > near ? up : near;
      if (best >= 3) {
        this.match(best, up > near ? this.up : this.near);
        i += best;
      } else {
        this.put(LIT_CODE[src[i]], LIT_LEN[src[i]]);
        i++;
      }
    }
  }

  finish(): Uint8Array {
    this.put(LIT_CODE[256], LIT_LEN[256]);
    if (this.held) this.put(0, 8 - this.held);
    put32(this.out, this.len, ((this.b << 16) | this.a) >>> 0);
    return this.out.subarray(0, this.len + 4);
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const codes = new Array<number>(4096);
  let n = 0;
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const v = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    codes[n++] = B64.charCodeAt(v >> 18);
    codes[n++] = B64.charCodeAt((v >> 12) & 63);
    codes[n++] = B64.charCodeAt((v >> 6) & 63);
    codes[n++] = B64.charCodeAt(v & 63);
    if (n === 4096) {
      parts.push(String.fromCharCode.apply(null, codes));
      n = 0;
    }
  }
  if (n) parts.push(String.fromCharCode.apply(null, codes.slice(0, n)));
  const rest = bytes.length - i;
  if (rest) {
    const v = (bytes[i] << 16) | (rest === 2 ? bytes[i + 1] << 8 : 0);
    parts.push(B64[v >> 18] + B64[(v >> 12) & 63] + (rest === 2 ? B64[(v >> 6) & 63] : "=") + "=");
  }
  return parts.join("");
}

function png(width: number, height: number, rgb: Uint8Array, idat: Uint8Array): string {
  const head = new Uint8Array(13);
  put32(head, 0, width);
  put32(head, 4, height);
  head[8] = 8;
  head[9] = 3;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk("IHDR", head), chunk("PLTE", rgb), chunk("tRNS", Uint8Array.of(0)), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return `data:image/png;base64,${base64(all)}`;
}

/** Bakes `count` frames in a grid. Yields between small pieces of work and returns a data URI. */
export function* bake(color: CaptainAvatarColor, seed: number, cell: number, count: number, cols: number): Generator<void, string, void> {
  const { rgb, index } = palette(color);
  const rows = Math.ceil(count / cols);
  const width = cell * cols;
  const height = cell * rows;
  const stride = width + 1;
  const raw = new Uint8Array(stride * height);
  // Nearest neighbour keeps the dots square.
  const map = new Uint8Array(cell);
  for (let i = 0; i < cell; i++) map[i] = Math.floor(((i + 0.5) * N) / cell);
  const zip = new Deflater(raw, stride);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const f = r * cols + c;
      if (f >= count) break;
      const px = captainAvatarFrame(seed, f);
      const left = 1 + c * cell;
      for (let y = 0; y < cell; y++) {
        const at = (r * cell + y) * stride + left;
        if (y > 0 && map[y] === map[y - 1]) {
          raw.copyWithin(at, at - stride, at - stride + cell);
          continue;
        }
        const line = map[y] * N;
        for (let x = 0; x < cell; x++) {
          const i = line + map[x];
          raw[at + x] = index[px[i] * N * N + i];
        }
      }
      yield;
    }
    const top = r * cell * stride;
    zip.push(top, top + cell * stride);
    yield;
  }
  return png(width, height, rgb, zip.finish());
}
