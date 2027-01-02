// Finds the document references a host vouched for inside the text they came with.
import type { Doc, Message } from "../protocol/types.ts";

export type Hit = { at: number; end: number; doc: Doc };

export type DocIndex = {
  /** The reference written exactly so. */
  get(ref: string): Doc | undefined;
  /** Bare mentions in prose, longest first where they overlap. */
  find(text: string): Hit[];
};

const word = (c: string) => {
  if (!c) return false;
  const n = c.charCodeAt(0);
  if (n < 128) return (n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122) || n === 95;
  // Latin, Greek, Cyrillic and the like. CJK runs without spaces, so it counts as an edge.
  return (n >= 0xc0 && n < 0x2000 && n !== 0xd7 && n !== 0xf7 && (n < 0xe00 || n > 0xeff)) || (n >= 0xfb00 && n < 0xff00);
};
const PATHY = "/\\~@%+-$";

/** Emphasis marks left around a token in unparsed text. */
function wrapped(t: string, i: number, end: number) {
  for (const mark of ["__", "_"]) {
    if (i >= mark.length && t.startsWith(mark, i - mark.length) && t.startsWith(mark, end)) {
      const before = t[i - mark.length - 1] ?? "";
      const after = t[end + mark.length] ?? "";
      if (!word(before) && !word(after) && !(before && PATHY.includes(before))) return true;
    }
  }
  return false;
}

function startsAt(t: string, i: number) {
  if (i === 0) return true;
  const c = t[i - 1];
  // Strikethrough may open right before the token.
  if (c === "~" && t[i - 2] === "~") {
    const before = t[i - 3] ?? "";
    return !word(before) && !(before && PATHY.includes(before));
  }
  if (word(c) || PATHY.includes(c) || "#?&:^".includes(c)) return false;
  if (c === ".") {
    let k = i - 1;
    while (k >= 0 && t[k] === ".") k--;
    return k < 0 || (!word(t[k]) && !PATHY.includes(t[k]));
  }
  return true;
}

function endsAt(t: string, i: number) {
  if (i >= t.length) return true;
  const c = t[i];
  if (c === "~" && t[i + 1] === "~") return true;
  if (word(c) || PATHY.includes(c)) return false;
  if (c === ".") return !word(t[i + 1] ?? "") && t[i + 1] !== "/";
  return true;
}

export function docIndex(docs: readonly Doc[] | undefined): DocIndex | null {
  if (!docs?.length) return null;
  const map = new Map<string, Doc>();
  const byFirst = new Map<string, Doc[]>();
  for (const d of docs) {
    if (map.has(d.ref)) continue;
    map.set(d.ref, d);
    if (d.ref.trim() !== d.ref || d.ref.includes("\n")) continue;
    const list = byFirst.get(d.ref[0]);
    if (list) list.push(d);
    else byFirst.set(d.ref[0], [d]);
  }
  for (const list of byFirst.values()) list.sort((a, b) => b.ref.length - a.ref.length);
  return {
    get: (ref) => map.get(ref),
    find(text) {
      const hits: Hit[] = [];
      for (let i = 0; i < text.length; i++) {
        const list = byFirst.get(text[i]);
        if (!list) continue;
        const free = startsAt(text, i);
        if (!free && text[i - 1] !== "_") continue;
        for (const doc of list) {
          const end = i + doc.ref.length;
          if (text.startsWith(doc.ref, i) && ((free && endsAt(text, end)) || (!free && wrapped(text, i, end)))) {
            hits.push({ at: i, end, doc });
            i = end - 1;
            break;
          }
        }
      }
      return hits;
    },
  };
}

/**
 * References for a member's task, which carries none of its own: those of the
 * member's messages, then of the team cards that assigned it.
 */
export function memberDocs(memberId: string, own: readonly Message[], feed: readonly Message[]): Doc[] {
  const out = new Map<string, Doc>();
  const add = (list: readonly Doc[] | undefined, within?: string) => {
    for (const d of list ?? []) if (!out.has(d.ref) && (within === undefined || within.includes(d.ref))) out.set(d.ref, d);
  };
  for (const m of own) add(m.docs);
  for (let i = feed.length - 1; i >= 0; i--) {
    const m = feed[i];
    if (!m.docs || m.feed?.kind !== "team") continue;
    for (const r of m.feed.runs) if (r.id === memberId && r.task) add(m.docs, r.task);
  }
  return [...out.values()];
}

// ---------- Display ----------

/** The folder part of a project path, or "". */
export function folderOf(path: string | undefined): string {
  const p = (path ?? "").replace(/\\/g, "/");
  const cut = p.lastIndexOf("/");
  return cut > 0 ? p.slice(0, cut) : "";
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1).replace(/\.0$/, "") : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1).replace(/\.0$/, "") : Math.round(mb)} MB`;
}

/** Bytes of a string in UTF-8. */
export function utf8Size(t: string): number {
  let n = t.length;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c >= 0x80) n += c < 0x800 || (c >= 0xd800 && c < 0xe000) ? 1 : 2;
  }
  return n;
}

export function editedAgo(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60000);
  if (m < 1) return "Edited just now";
  if (m < 60) return `Edited ${m}m ago`;
  if (m < 1440) return `Edited ${Math.floor(m / 60)}h ago`;
  if (m < 10080) return `Edited ${Math.floor(m / 1440)}d ago`;
  const d = new Date(at);
  const year = d.getFullYear() !== new Date(now).getFullYear();
  return `Edited ${d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(year ? { year: "numeric" as const } : {}) })}`;
}

/** Minutes to read, at least one. */
export function readMinutes(text: string): number {
  let words = 0;
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const space = c === 32 || c === 10 || c === 9 || c === 13;
    if (!space && !inside) words++;
    inside = !space;
  }
  return Math.max(1, Math.round(words / 230));
}
