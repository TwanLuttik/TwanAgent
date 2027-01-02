// A small markdown parser for chat text. `parseDocument` reads whole files,
// with the extras those tend to use.
import type { Doc } from "../protocol/types.ts";
import type { DocIndex, Hit } from "./docs.ts";

type Style = { b?: boolean; i?: boolean; s?: boolean; u?: boolean; mark?: boolean; code?: boolean; href?: string; doc?: Doc; /** Source of an image, which is never fetched. */ img?: string; note?: boolean };
export type Span = Style & { text: string };
export type Align = "left" | "center" | "right";
export type Meta = { key: string; value: string; /** Set when the value refers to a document. */ spans?: Span[] };
/** `indent` nests a block under a list item. */
type Nested = { indent?: number };
export type Block = Nested &
  (
    | { t: "p"; spans: Span[] }
    | { t: "h"; level: number; spans: Span[]; id?: string }
    | { t: "code"; text: string; lang: string }
    | { t: "quote"; blocks: Block[]; alert?: string }
    | { t: "li"; depth: number; marker: string; spans: Span[]; task?: boolean }
    | { t: "table"; rows: Span[][][]; align?: Align[] }
    | { t: "image"; alt: string; src: string; href?: string; doc?: Doc }
    | { t: "meta"; fields: Meta[]; raw: string }
    | { t: "hr" }
  );

type Ctx = { docs: DocIndex | null; full: boolean; refs: Map<string, string>; notes: Map<string, number> };
const CHAT: Ctx = { docs: null, full: false, refs: new Map(), notes: new Map() };

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|!?\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__(?!\w)|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\\([\\`*_{}[\]()#+\-.!|>~])/g;
// The same groups, with bounded runs so a stray marker in a long file stays cheap.
const FULL = /(`+)([\s\S]{0,2000}?[^`])\1(?!`)|!?\[([^\]]{0,500})\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]{0,2000}?\S)\*\*|__(?=\S)([\s\S]{0,2000}?\S)__(?!\w)|~~(?=\S)([\s\S]{0,2000}?\S)~~|\*(?=[^\s*])([\s\S]{0,2000}?[^\s*])\*|(^|[^\w])_(?=\S)([^_]{0,2000}?\S)_(?!\w)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\\([!-/:-@[-`{-~])/g;

// ---------- HTML ----------

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™",
  rarr: "→", larr: "←", uarr: "↑", darr: "↓", harr: "↔", rArr: "⇒", bull: "•", middot: "·", times: "×", divide: "÷", deg: "°", plusmn: "±",
  laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", check: "✓", euro: "€", pound: "£", yen: "¥", sect: "§", para: "¶",
  le: "≤", ge: "≥", ne: "≠", infin: "∞", ensp: " ", emsp: " ", thinsp: " ", zwj: "", zwnj: "",
};
function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (all, e: string) => {
    if (e[0] !== "#") return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : all;
    const n = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : all;
  });
}

const TAG = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>`=]+))?)*)\s*(\/?)>/;
function attr(attrs: string, name: string): string {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

const TAG_STYLE: Record<string, Style> = {
  b: { b: true }, strong: { b: true }, i: { i: true }, em: { i: true }, cite: { i: true }, var: { i: true }, dfn: { i: true },
  s: { s: true }, del: { s: true }, strike: { s: true }, u: { u: true }, ins: { u: true }, mark: { mark: true },
  code: { code: true }, kbd: { code: true }, samp: { code: true }, tt: { code: true },
};
const BARE_TAGS = new Set(["span", "small", "sub", "sup", "abbr", "font", "big", "q", "time", "label", "picture", "source", "wbr", "center", "div", "p", "section", "figure", "figcaption", "details", "summary", "nobr"]);

/** Index of the tag closing one opened just before `from`, or -1. */
function closing(src: string, tag: string, from: number): { at: number; end: number } | null {
  const re = new RegExp(`<(/?)${tag}(?=[\\s>/])[^>]*>`, "gi");
  re.lastIndex = from;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (!m[1]) depth++;
    else if (depth-- === 0) return { at: m.index, end: m.index + m[0].length };
  }
  return null;
}

// ---------- Links ----------

const label = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/** The `]` matching the `[` at `at`, or -1. */
function bracket(src: string, at: number): number {
  let depth = 0;
  const stop = Math.min(src.length, at + 1000);
  for (let i = at; i < stop; i++) {
    const c = src[i];
    if (c === "\\") i++;
    else if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > 0 && end < stop) i = end;
    } else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return -1;
}

/** `(target "title")` at `at`. */
function destination(src: string, at: number): { href: string; end: number } | null {
  if (src[at] !== "(") return null;
  let i = at + 1;
  while (/\s/.test(src[i] ?? "")) i++;
  let href: string;
  if (src[i] === "<") {
    const end = src.indexOf(">", i);
    if (end < 0 || src.slice(i, end).includes("\n")) return null;
    href = src.slice(i + 1, end);
    i = end + 1;
  } else {
    const from = i;
    let depth = 0;
    for (; i < src.length && i - from < 2048; i++) {
      const c = src[i];
      if (c === "\\") i++;
      else if (/\s/.test(c)) break;
      else if (c === "(") depth++;
      else if (c === ")") {
        if (!depth) break;
        depth--;
      }
    }
    href = src.slice(from, i);
  }
  const rest = /^\s*(?:(?:"[^"]*"|'[^']*'|\([^)]*\))\s*)?\)/.exec(src.slice(i, i + 600));
  return rest ? { href, end: i + rest[0].length } : null;
}

const imageName = (src: string) => {
  if (/^data:/i.test(src)) return "Image";
  const name = src.replace(/[?#].*$/, "").split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(name) || "Image";
  } catch {
    return name || "Image";
  }
};

// ---------- Inline ----------

type Extra = { end: number; spans: Span[] } | { end: number; text: string };

function linkSpans(text: string, href: string, base: Style, ctx: Ctx): Span[] {
  const doc = ctx.docs?.get(href);
  const style: Style = { ...base, href };
  if (doc) style.doc = doc;
  return spansOf(text || href, style, ctx);
}

function imageSpan(alt: string, src: string, base: Style): Span[] {
  const text = decode(alt.replace(/[*_`]/g, "")).trim() || imageName(src);
  return [{ ...base, text, img: src || " " }];
}

/** Syntax beyond the chat basics at `i`. */
function extra(src: string, i: number, base: Style, ctx: Ctx): Extra | null {
  const c = src[i];
  if (c === "[" || (c === "!" && src[i + 1] === "[")) {
    const img = c === "!";
    const open = img ? i + 1 : i;
    const close = bracket(src, open);
    if (close < 0) return null;
    const text = src.slice(open + 1, close);
    const dest = destination(src, close + 1);
    if (!ctx.full && (dest || !ctx.refs.size)) {
      // Chat only reads the wider forms for a known document.
      if (!dest || img || !ctx.docs?.get(dest.href)) return null;
      return { end: dest.end, spans: linkSpans(text, dest.href, base, ctx) };
    }
    if (dest) return { end: dest.end, spans: img ? imageSpan(text, dest.href, base) : dest.href ? linkSpans(text, dest.href, base, ctx) : spansOf(text, base, ctx) };
    if (!img && text[0] === "^") {
      const n = ctx.notes.get(label(text));
      return n ? { end: close + 1, spans: [{ ...base, text: `[${n}]`, note: true }] } : null;
    }
    if (!ctx.refs.size || base.href) return null;
    let key = text;
    let end = close + 1;
    if (src[end] === "[" && src[end + 1] !== "^") {
      const stop = src.indexOf("]", end);
      if (stop > 0) {
        key = src.slice(end + 1, stop) || text;
        end = stop + 1;
      }
    }
    const href = ctx.refs.get(label(key));
    if (href === undefined || (!ctx.full && src[end] === ":" && end === close + 1)) return null;
    return { end, spans: img ? imageSpan(text, href, base) : linkSpans(text, href, base, ctx) };
  }
  if (!ctx.full) return null;
  if (c === "*") {
    if (!src.startsWith("***", i)) return null;
    const m = /^\*\*\*(?=[^\s*])([\s\S]{0,1000}?[^\s*])\*\*\*/.exec(src.slice(i, i + 1010));
    return m ? { end: i + m[0].length, spans: spansOf(m[1], { ...base, b: true, i: true }, ctx) } : null;
  }
  if (c !== "<") return null;
  if (src.startsWith("<!--", i)) {
    const end = src.indexOf("-->", i + 4);
    return end < 0 ? null : { end: end + 3, text: "" };
  }
  const head = src.slice(i, i + 1500);
  const auto = /^<((?:https?|mailto|file):[^\s<>]+)>/i.exec(head);
  if (auto) return { end: i + auto[0].length, spans: [{ ...base, text: auto[1].replace(/^mailto:/i, ""), href: auto[1], ...(ctx.docs?.get(auto[1]) ? { doc: ctx.docs.get(auto[1]) } : {}) }] };
  const mail = /^<([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/.exec(head);
  if (mail) return { end: i + mail[0].length, spans: [{ ...base, text: mail[1], href: `mailto:${mail[1]}` }] };
  const t = TAG.exec(head);
  if (!t) return null;
  const tag = t[2].toLowerCase();
  const after = i + t[0].length;
  if (tag === "br") return { end: after, text: "\n" };
  if (tag === "img") return t[1] ? { end: after, text: "" } : { end: after, spans: imageSpan(attr(t[3], "alt"), attr(t[3], "src"), base) };
  const style = Object.prototype.hasOwnProperty.call(TAG_STYLE, tag) ? TAG_STYLE[tag] : undefined;
  if (!style && tag !== "a" && !BARE_TAGS.has(tag)) return null;
  if (t[1] || t[4]) return { end: after, text: "" };
  const shut = closing(src, tag, after);
  if (!shut) return { end: after, text: "" };
  const inner = src.slice(after, shut.at);
  if (tag === "a") {
    const href = attr(t[3], "href").trim();
    return { end: shut.end, spans: href ? linkSpans(inner, href, base, ctx) : spansOf(inner, base, ctx) };
  }
  if (style?.code) {
    const sp = codeSpan(decode(inner.replace(/<[^>]+>/g, "")).trim(), base, ctx);
    // Hosts read the inside of these tags as prose.
    const hits = !sp.doc && base.href === undefined && ctx.docs ? ctx.docs.find(sp.text) : [];
    return { end: shut.end, spans: hits.length ? splitHits(sp.text, hits, { ...base, code: true }) : [sp] };
  }
  return { end: shut.end, spans: spansOf(inner, { ...base, ...style }, ctx) };
}

function codeSpan(text: string, base: Style, ctx: Ctx): Span {
  const sp: Span = { ...base, text, code: true };
  const doc = base.href === undefined ? ctx.docs?.get(text) : undefined;
  if (doc) sp.doc = doc;
  return sp;
}

function splitHits(text: string, hits: Hit[], base: Style): Span[] {
  const out: Span[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.at > at) out.push({ ...base, text: text.slice(at, h.at) });
    out.push({ ...base, text: text.slice(h.at, h.end), doc: h.doc });
    at = h.end;
  }
  if (at < text.length) out.push({ ...base, text: text.slice(at) });
  return out;
}

const SPECIAL_FULL = /[!\[<*]/g;
const SPECIAL_CHAT = /\[/g;

function spansOf(src: string, base: Style, ctx: Ctx): Span[] {
  const out: Span[] = [];
  const bare = ctx.docs && base.href === undefined ? ctx.docs : null;
  let plain = "";
  const flush = () => {
    if (!plain) return;
    const src = plain;
    plain = "";
    // Refs are matched as written, before entities are decoded.
    const parts = splitHits(src, bare ? bare.find(src) : [], base);
    for (const sp of parts) out.push(ctx.full && !sp.doc ? { ...sp, text: decode(sp.text) } : sp);
  };
  const re = new RegExp(ctx.full ? FULL.source : INLINE.source, "g");
  const wide = ctx.full || !!ctx.docs;
  const special = ctx.full ? SPECIAL_FULL : SPECIAL_CHAT;
  // References with markup characters in them must survive as written.
  const guarded = bare ? bare.find(src).filter((h) => /[*_~\\`]/.test(h.doc.ref)) : [];
  let at = 0;
  let m: RegExpExecArray | null | undefined;
  let from = 0;
  let next = wide ? -2 : -1;
  const seek = (k: number) => {
    special.lastIndex = k;
    return special.exec(src)?.index ?? -1;
  };
  for (;;) {
    if (m === undefined || (m && m.index < from)) {
      re.lastIndex = from;
      m = re.exec(src);
    }
    if (next !== -1) {
      if (next < from) next = seek(from);
      let x: Extra | null = null;
      let pos = -1;
      while (next >= 0 && (!m || next <= m.index)) {
        pos = next;
        const skip = (pos > 0 && src[pos - 1] === "\\" && pos - 1 >= from) || (src[pos] === "*" && (!m || m.index !== pos));
        x = skip ? null : extra(src, pos, base, ctx);
        if (x) break;
        next = seek(pos + 1);
      }
      if (x) {
        plain += src.slice(at, pos);
        at = from = x.end;
        if ("text" in x) plain += x.text;
        else {
          flush();
          out.push(...x.spans);
        }
        continue;
      }
    }
    if (!m) break;
    const start = m.index + (m[10] !== undefined ? m[9].length : 0);
    const shield = guarded.find((h) => start >= h.at && start < h.end);
    if (shield) {
      from = shield.end;
      continue;
    }
    plain += src.slice(at, m.index);
    at = from = m.index + m[0].length;
    if (m[12] !== undefined) {
      plain += m[12];
      continue;
    }
    if (m[10] !== undefined) plain += m[9];
    flush();
    if (m[2] !== undefined) out.push(codeSpan(m[2].trim() || m[2], base, ctx));
    else if (m[4] !== undefined) out.push(...linkSpans(m[3] || m[4], m[4], base, ctx));
    else if (m[5] !== undefined || m[6] !== undefined) out.push(...spansOf(m[5] ?? m[6], { ...base, b: true }, ctx));
    else if (m[7] !== undefined) out.push(...spansOf(m[7], { ...base, s: true }, ctx));
    else if (m[8] !== undefined) out.push(...spansOf(m[8], { ...base, i: true }, ctx));
    else if (m[10] !== undefined) out.push(...spansOf(m[10], { ...base, i: true }, ctx));
    else if (m[11] !== undefined) out.push({ ...base, text: m[11], href: m[11] });
  }
  plain += src.slice(at);
  flush();
  return out;
}

export function inline(src: string, base: Omit<Span, "text"> = {}, docs: DocIndex | null = null): Span[] {
  return spansOf(src, base, docs ? { ...CHAT, docs } : CHAT);
}

// ---------- Blocks ----------

const FENCE = /^\s*(`{3,}|~{3,})\s*([^`\s]*)/;
const LISTED_FENCE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)((?:`{3,}|~{3,}).*)$/;
const HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FULL_HEAD = /^\s{0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const FULL_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const SETEXT = /^\s{0,3}(=+|-+)\s*$/;
const ALERT = /^\[!(note|tip|important|warning|caution|info|danger|success|question|example|bug|abstract|todo)\][+-]?[ \t]*(.*)$/i;

const split = (l: string) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
const indentOf = (l: string) => {
  let n = 0;
  for (const c of l) {
    if (c === " ") n++;
    else if (c === "\t") n += 4;
    else break;
  }
  return n;
};
const dedent = (l: string, n: number) => {
  let i = 0;
  for (let w = 0; i < l.length && w < n && (l[i] === " " || l[i] === "\t"); i++) w += l[i] === "\t" ? 4 : 1;
  return l.slice(i);
};

/** Joins wrapped lines of a file, keeping deliberate breaks. */
function flow(lines: string[]): string {
  let out = "";
  lines.forEach((l, i) => {
    const t = l.trim();
    if (i === lines.length - 1) out += t;
    else if (/[^\\]\\$/.test(t)) out += t.slice(0, -1) + "\n";
    else if (/ {2,}$/.test(l) || /<br\s*\/?>$/i.test(t)) out += t + (/<br\s*\/?>$/i.test(t) ? "" : "\n");
    else out += t + " ";
  });
  return out;
}

function trimSpans(spans: Span[]): Span[] {
  const out = spans.slice();
  while (out.length && !out[0].img && !out[0].code) {
    const t = out[0].text.trimStart();
    if (t) {
      out[0] = { ...out[0], text: t };
      break;
    }
    out.shift();
  }
  while (out.length && !out[out.length - 1].img && !out[out.length - 1].code) {
    const last = out[out.length - 1];
    const t = last.text.trimEnd();
    if (t) {
      out[out.length - 1] = { ...last, text: t };
      break;
    }
    out.pop();
  }
  return out;
}

function paragraph(src: string, ctx: Ctx, out: Block[]) {
  const spans = spansOf(src, {}, ctx);
  if (!ctx.full) return void out.push({ t: "p", spans });
  const kept = trimSpans(spans);
  if (!kept.length) return;
  if (kept.some((s) => s.img) && kept.every((s) => s.img || !s.text.trim())) {
    for (const s of kept) if (s.img) out.push({ t: "image", alt: s.text, src: s.img.trim(), ...(s.href ? { href: s.href } : {}), ...(s.doc ? { doc: s.doc } : {}) });
    return;
  }
  out.push({ t: "p", spans: kept });
}

const WRAPPER = /^\s*(?:<\/?(?:div|p|center|section|article|figure|figcaption|picture|details|header|footer|main|aside|span|br|source|nav|dl|dt|dd)(?:\s[^>]*)?\/?>\s*)+$/i;

function htmlTable(html: string, ctx: Ctx): Block | null {
  const rows: Span[][][] = [];
  for (const r of html.match(/<tr[\s>][\s\S]*?(?:<\/tr>|(?=<tr[\s>])|$)/gi) ?? []) {
    const cells = (r.match(/<t[hd][\s>][\s\S]*?(?:<\/t[hd]>|(?=<t[hd][\s>])|$)/gi) ?? []).map((c) => trimSpans(spansOf(c.replace(/^<[^>]*>|<\/t[hd]>$/gi, "").replace(/\s+/g, " "), {}, ctx)));
    if (cells.length) rows.push(cells);
  }
  return rows.length ? { t: "table", rows } : null;
}

function blocksOf(lines: string[], ctx: Ctx, nest = 0): Block[] {
  const out: Block[] = [];
  const full = ctx.full;
  const read = (s: string) => spansOf(s, {}, ctx);
  let para: string[] = [];
  let size = 0;
  // Open list levels in a file: where each marker and its text start.
  let levels: { at: number; body: number }[] = [];
  const end = () => {
    if (para.length) paragraph(full ? flow(para) : para.join("\n"), ctx, out);
    para = [];
    size = 0;
  };
  const heading = (level: number, text: string) => out.push({ t: "h", level, spans: read(text) });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) {
      end();
      continue;
    }
    if (full) {
      const ind = indentOf(line);
      const item = ITEM.test(line) && !RULE.test(line);
      if (levels.length && !item) {
        while (levels.length && ind < Math.min(levels[levels.length - 1].body, levels[levels.length - 1].at + 2)) levels.pop();
        if (levels.length && nest < 8) {
          // Content set apart under a list item.
          end();
          const cut = Math.min(ind, levels[levels.length - 1].body);
          const body: string[] = [];
          for (; i < lines.length; i++) {
            const l = lines[i];
            if (l.trim() && indentOf(l) < cut) break;
            body.push(dedent(l, cut));
          }
          i--;
          const depth = Math.min(5, levels.length);
          for (const b of blocksOf(body, ctx, nest + 1)) out.push(b.t === "li" ? { ...b, depth: Math.min(5, b.depth + depth) } : { ...b, indent: Math.min(5, (b.indent ?? 0) + depth) });
          continue;
        }
      }
      if (para.length && (m = SETEXT.exec(line)) && !(m[1][0] === "-" && para.length > 3)) {
        const text = flow(para);
        para = [];
        size = 0;
        heading(m[1][0] === "=" ? 1 : 2, text);
        continue;
      }
      if (!para.length && ind >= 4 && !item && !FENCE.test(line)) {
        const body: string[] = [];
        for (; i < lines.length && (!lines[i].trim() || indentOf(lines[i]) >= 4); i++) body.push(dedent(lines[i], 4));
        i--;
        out.push({ t: "code", text: body.join("\n").trimEnd(), lang: "" });
        continue;
      }
      if (line.trimStart()[0] === "<") {
        const t = line.trim();
        if (WRAPPER.test(t)) {
          end();
          continue;
        }
        if (/^<hr\s*\/?>$/i.test(t)) {
          end();
          out.push({ t: "hr" });
          continue;
        }
        if ((m = /^<(h[1-6]|summary)(?:\s[^>]*)?>([\s\S]*?)<\/\1>$/i.exec(t))) {
          end();
          if (m[1].toLowerCase() === "summary") {
            const spans = trimSpans(spansOf(m[2], { b: true }, ctx));
            if (spans.length) out.push({ t: "p", spans });
          } else heading(Number(m[1][1]), m[2].trim());
          continue;
        }
        if ((m = /^<(pre|table|ul|ol|blockquote|script|style)(?:\s[^>]*)?>/i.exec(t))) {
          const tag = m[1].toLowerCase();
          const shut = `</${tag}>`;
          let j = i;
          while (j < lines.length && j - i < 2000 && !lines[j].toLowerCase().includes(shut)) j++;
          if (j < lines.length && j - i < 2000) {
            end();
            const html = lines.slice(i, j + 1).join("\n").trim();
            i = j;
            const inner = html.replace(/^<[^>]*>/, "").replace(new RegExp(`</${tag}>\\s*$`, "i"), "");
            if (tag === "pre") out.push({ t: "code", text: decode(inner.replace(/<\/?code[^>]*>/gi, "")).replace(/^\n|\n$/g, ""), lang: "" });
            else if (tag === "table") {
              const tb = htmlTable(inner, ctx);
              if (tb) out.push(tb);
            } else if (tag === "ul" || tag === "ol") {
              (inner.match(/<li[\s>][\s\S]*?(?:<\/li>|(?=<li[\s>])|$)/gi) ?? []).forEach((li, n) =>
                out.push({ t: "li", depth: 0, marker: tag === "ol" ? `${n + 1}.` : "•", spans: trimSpans(read(li.replace(/^<[^>]*>|<\/li>$/gi, "").replace(/\s+/g, " "))) }));
            } else if (tag === "blockquote" && nest < 8) out.push({ t: "quote", blocks: blocksOf(inner.split("\n"), ctx, nest + 1) });
            continue;
          }
        }
      }
    }
    // With documents listed, fences are read as the host reads them, so none of them ends up inside code.
    const exact = full || !!ctx.docs;
    const listed = exact ? LISTED_FENCE.exec(line) : null;
    const fenced = listed ? listed[2] : line;
    if ((m = FENCE.exec(fenced)) && !(exact && m[1][0] === "`" && fenced.trim().slice(m[1].length).includes("`"))) {
      end();
      const body: string[] = [];
      const ind = listed ? listed[1].length : full ? indentOf(line) : 0;
      const shut = exact ? new RegExp(`^\\s*${m[1][0] === "`" ? "`" : "~"}{${m[1].length},}\\s*$`) : null;
      while (++i < lines.length && !(shut ? shut.test(lines[i]) : lines[i].trim().startsWith(m[1]))) body.push(ind ? dedent(lines[i], ind) : lines[i]);
      out.push({ t: "code", text: body.join("\n"), lang: m[2] });
    } else if ((m = (full ? FULL_HEAD : HEAD).exec(line))) {
      end();
      levels = [];
      if (!full) heading(m[1].length, m[2]);
      else {
        const text = (m[2] ?? "").trim().replace(/(?:^|[ \t]+)#+$/, "").replace(/[ \t]+\{#[^}]*\}$/, "").trim();
        if (text) heading(m[1].length, text);
      }
    } else if (RULE.test(line)) {
      end();
      levels = [];
      out.push({ t: "hr" });
    } else if (/^\s*>/.test(line)) {
      end();
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      if (!full) out.push({ t: "quote", blocks: blocksOf(body, ctx) });
      else if (nest > 8) paragraph(flow(body), ctx, out);
      else {
        const a = ALERT.exec(body[0].trim());
        if (a) {
          if (a[2]) body.splice(0, 1, `**${a[2]}**`, "");
          else body.shift();
          out.push({ t: "quote", blocks: blocksOf(body, ctx, nest + 1), alert: a[1].toLowerCase() });
        } else out.push({ t: "quote", blocks: blocksOf(body, ctx, nest + 1) });
      }
    } else if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && (full ? FULL_SEP : SEP).test(lines[i + 1])) {
      end();
      const cells = (l: string) => split(l).map(read);
      const rows = [cells(line)];
      const align = full ? split(lines[i + 1]).map((c): Align => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left")) : undefined;
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
      i--;
      out.push(align ? { t: "table", rows, align } : { t: "table", rows });
    } else if ((m = ITEM.exec(line))) {
      end();
      let body = m[3];
      let depth = Math.min(4, Math.floor(m[1].replace(/\t/g, "  ").length / 2));
      if (full) {
        const at = indentOf(line);
        while (levels.length && levels[levels.length - 1].at >= at) levels.pop();
        levels.push({ at, body: at + m[2].length + 1 });
        depth = Math.min(5, levels.length - 1);
        const parts = [m[3]];
        while (i + 1 < lines.length && lines[i + 1].trim()) {
          const next = lines[i + 1];
          if (ITEM.test(next) || FENCE.test(next) || RULE.test(next) || FULL_HEAD.test(next) || /^\s*>/.test(next) || WRAPPER.test(next)) break;
          if (next.includes("|") && i + 2 < lines.length && lines[i + 2].includes("|") && FULL_SEP.test(lines[i + 2])) break;
          parts.push(next);
          i++;
        }
        body = flow(parts);
      } else while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !ITEM.test(lines[i + 1]) && !FENCE.test(lines[i + 1])) body += "\n" + lines[++i].trim();
      let marker = /\d/.test(m[2]) ? m[2].replace(")", ".") : "•";
      const task = /^\[([ xX])\]\s+/.exec(body);
      if (task) {
        marker = task[1] === " " ? "☐" : "☑";
        body = body.slice(task[0].length);
      }
      const li: Block = { t: "li", depth, marker, spans: read(body) };
      if (full && task) li.task = task[1] !== " ";
      out.push(li);
    } else {
      para.push(full ? line : line.trim());
      size += line.length;
      // A wall of text is cut up so it can be drawn in pieces.
      if (full && size > 3000) end();
    }
  }
  end();
  return out;
}

export function parseMarkdown(src: string, docs: DocIndex | null = null): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  if (!docs) return blocksOf(lines, CHAT);
  // Chat keeps definition lines in view, and lets `[x][ref]` open the document they name.
  const refs = new Map<string, string>();
  if (src.includes("]:"))
    for (const l of lines) {
      const m = DEF.exec(l);
      const target = m ? (m[2] ?? m[3]) : "";
      if (m && docs.get(target) && !refs.has(label(m[1]))) refs.set(label(m[1]), target);
    }
  return blocksOf(lines, { ...CHAT, docs, refs });
}

// ---------- Whole documents ----------

const unquote = (v: string) => v.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");

/** YAML or TOML front matter at the top of a file. */
function frontMatter(lines: string[]): { block: Block; next: number } | null {
  const open = lines[0]?.trimEnd();
  if (open !== "---" && open !== "+++") return null;
  const toml = open === "+++";
  let close = -1;
  for (let i = 1; i < lines.length && i < 400; i++) {
    const l = lines[i].trimEnd();
    if (l === open || (!toml && l === "...")) {
      close = i;
      break;
    }
  }
  if (close < 0) return null;
  const body = lines.slice(1, close);
  const KEY = toml ? /^([\w.-]+|"[^"]+")\s*=\s*(.*)$/ : /^([\w$][\w .$-]*?|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$/;
  const first = body.find((l) => l.trim() && !l.trim().startsWith("#"));
  if (first !== undefined && !KEY.test(first) && !(toml && /^\[.+\]$/.test(first.trim()))) return null;
  if (first === undefined && close > 1 && body.some((l) => l.trim())) return null;
  const fields: Meta[] = [];
  let cur: { key: string; parts: string[]; folded: boolean } | null = null;
  const done = () => {
    if (!cur) return;
    let value = cur.parts.join(cur.folded ? " " : ", ").trim();
    if (/^\[.*\]$/.test(value)) value = value.slice(1, -1).split(",").map(unquote).filter(Boolean).join(", ");
    if (value) fields.push({ key: cur.key, value });
    cur = null;
  };
  for (const l of body) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const k = KEY.exec(l);
    if (k) {
      done();
      const v = (k[2] ?? "").trim();
      const folded = /^[|>][+-]?$/.test(v);
      cur = { key: unquote(k[1]), parts: v && !folded ? [unquote(v)] : [], folded };
    } else if (cur) cur.parts.push(unquote(l.trim().replace(/^-\s+/, "")));
  }
  done();
  return { block: { t: "meta", fields, raw: body.join("\n") }, next: close + 1 };
}

/** Drops HTML comments that stand outside code. Inline ones inside a line go too. */
function uncomment(lines: string[]): string[] {
  const out: string[] = [];
  let fence = "";
  let inside = false;
  for (const raw of lines) {
    let l = raw;
    if (fence) {
      if (l.trim().startsWith(fence)) fence = "";
      out.push(l);
      continue;
    }
    if (inside) {
      const e = l.indexOf("-->");
      if (e < 0) continue;
      inside = false;
      l = l.slice(e + 3);
      if (!l.trim()) continue;
    }
    const f = FENCE.exec(l);
    if (f) {
      fence = f[1];
      out.push(l);
      continue;
    }
    if (!l.includes("<!--")) {
      out.push(l);
      continue;
    }
    let kept = "";
    let i = 0;
    while (i < l.length) {
      const tick = l.indexOf("`", i);
      const c = l.indexOf("<!--", i);
      if (c < 0) {
        kept += l.slice(i);
        break;
      }
      if (tick >= 0 && tick < c) {
        const e = l.indexOf("`", tick + 1);
        if (e > 0) {
          kept += l.slice(i, e + 1);
          i = e + 1;
          continue;
        }
      }
      kept += l.slice(i, c);
      const e = l.indexOf("-->", c + 4);
      if (e < 0) {
        inside = true;
        break;
      }
      i = e + 3;
    }
    if (kept.trim()) out.push(kept);
  }
  return out;
}

const DEF = /^\s{0,3}\[([^\]^][^\]]{0,300})\]:\s*(?:<([^>]*)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
const NOTE = /^\s{0,3}\[(\^[^\]]+)\]:\s*(.*)$/;

/** The anchor GitHub gives a heading. */
export function slug(text: string): string {
  return text.trim().toLowerCase().replace(/[!-,./:-@[-^`{-~\u2000-\u206f\u2190-\u2bff]/g, "").replace(/ /g, "-");
}

export const spanText = (spans: readonly Span[]) => spans.map((s) => s.text).join("");

function anchor(blocks: Block[], seen: Map<string, number>) {
  for (const b of blocks) {
    if (b.t === "quote") anchor(b.blocks, seen);
    if (b.t !== "h") continue;
    const base = slug(spanText(b.spans));
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    b.id = n ? `${base}-${n}` : base;
  }
}

/** A whole markdown file. */
export function parseDocument(src: string, docs: DocIndex | null = null): Block[] {
  let lines = src.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  const fm = frontMatter(lines);
  if (fm) {
    if (docs && fm.block.t === "meta")
      for (const f of fm.block.fields) {
        const spans = rawSpans(f.value, docs);
        if (spans.some((s) => s.doc)) f.spans = spans;
      }
    if (fm.block.t === "meta" && fm.block.raw.trim()) out.push(fm.block);
    lines = lines.slice(fm.next);
  }
  lines = uncomment(lines);
  const ctx: Ctx = { docs, full: true, refs: new Map(), notes: new Map() };
  const notes: string[] = [];
  const kept: string[] = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = FENCE.exec(l);
    if (fence) {
      if (l.trim().startsWith(fence)) fence = "";
      kept.push(l);
      continue;
    }
    if (f) fence = f[1];
    else if (l.includes("]:")) {
      let m = NOTE.exec(l);
      if (m) {
        let text = m[2];
        while (i + 1 < lines.length && /^(?: {2,}|\t)\S/.test(lines[i + 1])) text += " " + lines[++i].trim();
        notes.push(text);
        ctx.notes.set(label(m[1]), notes.length);
        continue;
      }
      m = DEF.exec(l);
      // "[WIP]: something" in the middle of prose is more likely text.
      const target = m ? (m[2] ?? m[3]) : "";
      if (m && (/[/#.]/.test(target) || docs?.get(target))) {
        const key = label(m[1]);
        if (!ctx.refs.has(key)) ctx.refs.set(key, target);
        continue;
      }
    }
    kept.push(l);
  }
  for (const b of blocksOf(kept, ctx)) out.push(b);
  if (notes.length) {
    out.push({ t: "hr" });
    notes.forEach((n, i) => out.push({ t: "li", depth: 0, marker: `${i + 1}.`, spans: spansOf(n, {}, ctx) }));
  }
  anchor(out, new Map());
  return out;
}

// Previews flatten markdown to one line. These marks carry document links through that.
const OPEN = "\ue000";
const MID = "\ue001";
const SHUT = "\ue002";
const MARKED = /\ue000([^\ue001]*)\ue001([^\ue002]*)\ue002?/g;

type Piece = { t: "text" | "fence" | "code" | "link"; src: string; inner?: string; doc?: Doc };

const FENCE_OPEN = /^\s*(?:>\s*)*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(`{3,}|~{3,})(.*)$/;

/** Where a fenced block that opens on the line at `at` ends, or -1. */
function fenceEnd(src: string, at: number): number {
  let nl = src.indexOf("\n", at);
  const m = FENCE_OPEN.exec(src.slice(at, nl < 0 ? src.length : nl).replace(/\r$/, ""));
  if (!m || (m[1][0] === "`" && m[2].includes("`"))) return -1;
  const shut = new RegExp(`^\\s*(?:>\\s*)*${m[1][0]}{${m[1].length},}\\s*$`);
  while (nl >= 0) {
    const next = src.indexOf("\n", nl + 1);
    if (shut.test(src.slice(nl + 1, next < 0 ? src.length : next))) return next < 0 ? src.length : next;
    nl = next;
  }
  return src.length;
}

const ticks = (src: string, at: number) => {
  let n = 1;
  while (src[at + n] === "`") n++;
  return n;
};

/** Unparsed markdown cut into fences, code spans, links, and the text between. */
function pieces(src: string, docs: DocIndex): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  const push = (from: number, end: number, piece: Omit<Piece, "src">) => {
    if (from > at) out.push({ t: "text", src: src.slice(at, from) });
    out.push({ ...piece, src: src.slice(from, end) });
    at = end;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (i === 0 || src[i - 1] === "\n") {
      const end = fenceEnd(src, i);
      if (end >= 0) {
        push(i, end, { t: "fence" });
        i = end - 1;
        continue;
      }
    }
    if (c === "\\") i++;
    else if (c === "`") {
      const n = ticks(src, i);
      let close = -1;
      for (let k = src.indexOf("`", i + n); k >= 0; ) {
        const w = ticks(src, k);
        if (w === n) {
          close = k;
          break;
        }
        k = src.indexOf("`", k + w);
      }
      const inner = close < 0 ? "" : src.slice(i + n, close);
      if (close < 0 || /\n\s*\n/.test(inner)) {
        i += n - 1;
        continue;
      }
      push(i, close + n, { t: "code", inner: inner.trim(), doc: docs.get(inner.trim()) });
      i = close + n - 1;
    } else if (c === "[") {
      const close = bracket(src, i);
      const dest = close < 0 ? null : destination(src, close + 1);
      if (!dest) continue;
      const img = i > at && src[i - 1] === "!";
      push(img ? i - 1 : i, dest.end, { t: "link", inner: src.slice(i + 1, close) || dest.href, doc: img ? undefined : docs.get(dest.href) });
      i = dest.end - 1;
    }
  }
  if (at < src.length) out.push({ t: "text", src: src.slice(at) });
  return out;
}

/** `plain`, keeping the links to known documents for `unmark`. */
export function markedPlain(src: string, docs: DocIndex): string {
  const mark = (d: Doc, text: string) => `${OPEN}${d.ref}${MID}${text.replace(/[\ue000-\ue002]/g, "")}${SHUT}`;
  const held: string[] = [];
  const hold = (d: Doc, text: string) => `\ue003${held.push(mark(d, text)) - 1}\ue004`;
  let body = "";
  for (const p of pieces(src.replace(/[\ue000-\ue004]/g, ""), docs)) {
    if (p.t === "fence") body += " ";
    else if (p.t === "link") body += p.doc ? hold(p.doc, plain(p.inner!) || p.doc.ref) : p.src;
    else if (p.t === "code") body += p.doc ? hold(p.doc, p.inner!) : p.src.replace(/`{3,}/g, "`");
    else for (const sp of splitHits(p.src, docs.find(p.src), {})) body += sp.doc ? hold(sp.doc, sp.text) : sp.text;
  }
  return plain(body).replace(/\ue003(\d+)\ue004/g, (_a, n: string) => held[Number(n)]);
}

/** Unparsed text split at its document references. Markdown links to them show their label; code blocks stay plain. */
export function rawSpans(src: string, docs: DocIndex): Span[] {
  const out: Span[] = [];
  const add = (text: string, doc?: Doc) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (!doc && last && !last.doc) last.text += text;
    else out.push(doc ? { text, doc } : { text });
  };
  for (const p of pieces(src, docs)) {
    if (p.t === "text") for (const sp of splitHits(p.src, docs.find(p.src), {})) add(sp.text, sp.doc);
    else if (!p.doc) add(p.src);
    else if (p.t === "link") add(p.inner!, p.doc);
    else {
      const k = p.src.indexOf(p.inner!);
      add(p.src.slice(0, k));
      add(p.inner!, p.doc);
      add(p.src.slice(k + p.inner!.length));
    }
  }
  return out;
}

/** The distinct documents `src` refers to, in order. */
export function docsIn(src: string, docs: DocIndex | null): Doc[] {
  if (!docs || !src) return [];
  const seen = new Map<string, Doc>();
  for (const sp of rawSpans(src, docs)) if (sp.doc && !seen.has(sp.doc.id)) seen.set(sp.doc.id, sp.doc);
  return [...seen.values()];
}

/** The text of a marked preview, without its marks. */
export const unmarked = (s: string) => s.replace(MARKED, "$2");

/** Cuts a marked preview after `n` visible characters, never inside a link. */
export function cutMarked(s: string, n: number): string {
  let out = "";
  let left = n;
  let at = 0;
  for (const m of s.matchAll(MARKED)) {
    const gap = s.slice(at, m.index);
    if (gap.length >= left) return out + gap.slice(0, left);
    out += gap;
    left -= gap.length;
    if (m[2].length > left) return out;
    out += m[0];
    left -= m[2].length;
    at = m.index! + m[0].length;
  }
  return out + s.slice(at, at + left);
}

export const isMarked = (s: string) => s.includes(OPEN);

export function unmark(s: string, docs: DocIndex): Span[] {
  const out: Span[] = [];
  let at = 0;
  for (const m of s.matchAll(MARKED)) {
    if (m.index! > at) out.push({ text: s.slice(at, m.index) });
    const doc = docs.get(m[1]);
    out.push(doc ? { text: m[2], doc } : { text: m[2] });
    at = m.index! + m[0].length;
  }
  if (at < s.length) out.push({ text: s.slice(at) });
  return out;
}

/** One line of plain text. */
export function plain(src: string): string {
  return src
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/(\*\*|__|`|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
