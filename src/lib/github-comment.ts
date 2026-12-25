export type GithubMarkdown = { type: "markdown"; text: string };
export type GithubImage = { type: "image"; alt: string; src: string; href?: string; compact: boolean };
export type GithubDetails = { type: "details"; summary: string; open: boolean; pieces: GithubPiece[] };
export type GithubPiece = GithubMarkdown | GithubImage | GithubDetails;

export type CheckRow = { name: string; state: string };

const SENTINEL = /\u0000([01])\u0001([^\u0001]*)\u0001([^\u0001]*)\u0001([^\u0000]*)\u0000/g;
const VOID_TAGS = new Set(["br", "img", "source", "hr", "input", "wbr", "meta", "link", "col", "area", "base"]);
const DROP_TAGS = new Set(["script", "style", "iframe", "object", "embed", "noscript"]);
const UNWRAP_TAGS = new Set([
  "span",
  "sup",
  "sub",
  "font",
  "small",
  "center",
  "summary",
  "div",
  "p",
  "tbody",
  "thead",
  "tfoot",
  "pre",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

type Attrs = Record<string, string>;

type Tok =
  | { kind: "text"; text: string }
  | { kind: "open"; name: string; attrs: Attrs; void: boolean }
  | { kind: "close"; name: string };

type Frame = {
  name: string;
  attrs: Attrs;
  parts: string[];
  drop: boolean;
  rows: string[][];
  cells: string[];
  picture: { dark?: string; light?: string; src?: string; alt?: string } | null;
};

/**
 * GitHub comment bodies mix markdown with HTML from bots (Vercel, Actions).
 * Turn the safe parts into markdown, collapsible details, and images.
 * `dark` picks the picture source that matches the theme.
 */
export function githubPieces(body: string, dark = true): GithubPiece[] {
  const { text, slots } = maskCode(body);
  return unmaskPieces(piecesFromMasked(revealEncodedTags(text), dark), slots);
}

/** Last state wins, so a finished check replaces the pending copy of the same name. */
export function collapseChecks<T extends CheckRow>(checks: T[]): T[] {
  const index = new Map<string, number>();
  const out: T[] = [];
  for (const check of checks) {
    const name = check.name.trim().replace(/\s+/g, " ");
    if (!name) continue;
    const key = name.toLowerCase();
    const at = index.get(key);
    const next = { ...check, name };
    if (at == null) {
      index.set(key, out.length);
      out.push(next);
      continue;
    }
    const kept = out[at];
    if (kept && checkRank(kept.state) > checkRank(next.state)) continue;
    out[at] = next;
  }
  return out;
}

function checkRank(state: string): number {
  if (state === "fail") return 3;
  if (state === "pass") return 2;
  if (state === "pending") return 1;
  return 0;
}

export function checkHeadline(checks: CheckRow[]): { label: string; tone: "ok" | "err" | "warn" | "muted" } {
  if (checks.length === 0) return { label: "None", tone: "muted" };
  let fail = 0;
  let pending = 0;
  let pass = 0;
  for (const check of checks) {
    if (check.state === "fail") fail += 1;
    else if (check.state === "pending") pending += 1;
    else pass += 1;
  }
  if (fail) return { label: fail === 1 ? "1 failed" : `${fail} failed`, tone: "err" };
  if (pending && pass) return { label: `${pass} passed · ${pending} pending`, tone: "warn" };
  if (pending) return { label: pending === 1 ? "1 pending" : `${pending} pending`, tone: "warn" };
  return { label: pass === 1 ? "1 passed" : `${pass} passed`, tone: "ok" };
}

function piecesFromMasked(text: string, dark: boolean): GithubPiece[] {
  const out: GithubPiece[] = [];
  for (const chunk of splitDetails(text)) {
    if (chunk.kind === "text") {
      pushPieces(out, splitSentinels(htmlToMarkdown(chunk.text, dark)));
      continue;
    }
    const { summary, rest } = takeSummary(chunk.inner, dark);
    const pieces: GithubPiece[] = [];
    pushPieces(pieces, piecesFromMasked(rest, dark));
    out.push({ type: "details", summary, open: chunk.open, pieces });
  }
  return out;
}

function pushPieces(out: GithubPiece[], pieces: GithubPiece[]) {
  for (const piece of pieces) {
    if (piece.type === "markdown" && !piece.text.trim()) continue;
    out.push(piece);
  }
}

function unmaskPieces(pieces: GithubPiece[], slots: string[]): GithubPiece[] {
  return pieces.map((piece) => {
    if (piece.type === "markdown") return { ...piece, text: unmask(piece.text, slots) };
    if (piece.type === "details") return { ...piece, pieces: unmaskPieces(piece.pieces, slots) };
    return piece;
  });
}

/** Some bot comments store tags as `&lt;details&gt;`. Decode those once, outside code spans. */
function revealEncodedTags(text: string): string {
  if (!/&lt;\s*\/?[a-z]/i.test(text)) return text;
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function maskCode(input: string): { text: string; slots: string[] } {
  const slots: string[] = [];
  const put = (raw: string) => {
    const token = `\u0000C${slots.length}\u0000`;
    slots.push(raw);
    return token;
  };
  let text = input.replace(/```[\s\S]*?```/g, put);
  text = text.replace(/`[^`\n]+`/g, put);
  return { text, slots };
}

function unmask(text: string, slots: string[]): string {
  return text.replace(/\u0000C(\d+)\u0000/g, (_, index) => slots[Number(index)] ?? "");
}

function splitDetails(text: string): Array<{ kind: "text"; text: string } | { kind: "details"; open: boolean; inner: string }> {
  const out: Array<{ kind: "text"; text: string } | { kind: "details"; open: boolean; inner: string }> = [];
  const low = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    const start = low.indexOf("<details", i);
    if (start < 0) {
      out.push({ kind: "text", text: text.slice(i) });
      break;
    }
    const after = text[start + 8] ?? "";
    if (after && !/[\s>/]/.test(after)) {
      out.push({ kind: "text", text: text.slice(i, start + 8) });
      i = start + 8;
      continue;
    }
    if (start > i) out.push({ kind: "text", text: text.slice(i, start) });
    const openEnd = text.indexOf(">", start);
    if (openEnd < 0) {
      out.push({ kind: "text", text: text.slice(start) });
      break;
    }
    const openTag = text.slice(start, openEnd + 1);
    const open = /\sopen(?:\s*=|\s*>|>)/i.test(openTag);
    let depth = 1;
    let j = openEnd + 1;
    let closed = false;
    while (j < text.length && depth > 0) {
      const nextOpen = low.indexOf("<details", j);
      const nextClose = low.indexOf("</details>", j);
      if (nextClose < 0) break;
      const openIsTag = nextOpen >= 0 && /[\s>/]/.test(text[nextOpen + 8] ?? ">");
      if (openIsTag && nextOpen < nextClose) {
        depth += 1;
        j = nextOpen + 8;
        continue;
      }
      depth -= 1;
      if (depth === 0) {
        out.push({ kind: "details", open, inner: text.slice(openEnd + 1, nextClose) });
        j = nextClose + "</details>".length;
        closed = true;
        break;
      }
      j = nextClose + "</details>".length;
    }
    if (!closed) {
      out.push({ kind: "text", text: text.slice(start) });
      break;
    }
    i = j;
  }
  return out;
}

function takeSummary(inner: string, dark: boolean): { summary: string; rest: string } {
  const match = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner);
  if (!match) return { summary: "Details", rest: inner };
  const summary = plain(htmlToMarkdown(match[1] ?? "", dark)) || "Details";
  const rest = inner.slice(0, match.index) + inner.slice(match.index + match[0].length);
  return { summary, rest };
}

function plain(value: string): string {
  return value
    .replace(/\u0000[\s\S]*?\u0000/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitSentinels(text: string): GithubPiece[] {
  const pieces: GithubPiece[] = [];
  let last = 0;
  for (const match of text.matchAll(SENTINEL)) {
    const index = match.index ?? 0;
    const before = text.slice(last, index).trim();
    if (before) pieces.push({ type: "markdown", text: before });
    const src = match[2] ?? "";
    if (safeUrl(src)) {
      const href = match[4] ?? "";
      pieces.push({
        type: "image",
        compact: match[1] === "1",
        src,
        alt: match[3] ?? "",
        href: safeUrl(href) ?? undefined,
      });
    }
    last = index + match[0].length;
  }
  const after = text.slice(last).trim();
  if (after) pieces.push({ type: "markdown", text: after });
  return pieces;
}

function htmlToMarkdown(input: string, dark: boolean): string {
  const root: string[] = [];
  const stack: Frame[] = [];
  const top = () => (stack.length ? stack[stack.length - 1].parts : root);
  for (const tok of tokenize(input)) {
    if (tok.kind === "text") {
      top().push(decodeEntities(tok.text));
      continue;
    }
    if (tok.kind === "open") {
      if (tok.void) {
        top().push(voidTag(tok.name, tok.attrs, stack));
        continue;
      }
      stack.push({
        name: tok.name,
        attrs: tok.attrs,
        parts: [],
        drop: DROP_TAGS.has(tok.name),
        rows: [],
        cells: [],
        picture: tok.name === "picture" ? {} : null,
      });
      continue;
    }
    let frame = stack.pop();
    while (frame && frame.name !== tok.name && stack.length) {
      top().push(closeFrame(frame, stack, dark));
      frame = stack.pop();
    }
    if (frame && frame.name === tok.name) top().push(closeFrame(frame, stack, dark));
    else if (frame) top().push(closeFrame(frame, stack, dark));
  }
  while (stack.length) {
    const frame = stack.pop();
    if (frame) top().push(closeFrame(frame, stack, dark));
  }
  return cleanup(root.join(""));
}

function voidTag(name: string, attrs: Attrs, stack: Frame[]): string {
  if (name === "br") return inCell(stack) ? " " : "\n";
  if (name === "hr") return "\n\n---\n\n";
  if (name === "source") {
    const picture = nearestPicture(stack);
    if (!picture) return "";
    const media = attrs.media ?? "";
    const url = firstUrl(attrs.srcset ?? attrs.src ?? "");
    if (!url) return "";
    if (/prefers-color-scheme:\s*dark/i.test(media)) picture.dark = url;
    else if (/prefers-color-scheme:\s*light/i.test(media)) picture.light = url;
    return "";
  }
  if (name === "img") {
    const picture = nearestPicture(stack);
    const src = attrs.src ?? "";
    const alt = attrs.alt ?? "";
    if (picture) {
      if (!picture.src) picture.src = src;
      if (alt) picture.alt = alt;
      return "";
    }
    if (tiny(attrs)) return "";
    return imageSentinel(false, src, alt, "");
  }
  return "";
}

function closeFrame(frame: Frame, stack: Frame[], dark: boolean): string {
  if (frame.drop) return "";
  const inner = frame.parts.join("");
  if (frame.name === "td" || frame.name === "th") {
    const table = nearest(stack, "tr");
    table?.cells.push(inner.replace(/\s+/g, " ").trim());
    return "";
  }
  if (frame.name === "tr") {
    const table = nearest(stack, "table");
    table?.rows.push(frame.cells);
    return "";
  }
  if (frame.name === "table") return markdownTable(frame.rows);
  if (frame.name === "picture" && frame.picture) {
    const shot = frame.picture;
    const src = (dark ? shot.dark || shot.light : shot.light || shot.dark) || shot.src || "";
    return imageSentinel(true, src, shot.alt ?? "", "");
  }
  if (frame.name === "a") return closeAnchor(inner, frame.attrs.href ?? "");
  if (frame.name === "strong" || frame.name === "b") return wrap(inner, "**");
  if (frame.name === "em" || frame.name === "i") return wrap(inner, "*");
  if (frame.name === "del" || frame.name === "s" || frame.name === "strike") return wrap(inner, "~~");
  if (frame.name === "code" || frame.name === "kbd") return inner.includes("`") ? inner : `\`${inner}\``;
  if (frame.name === "relative-time") {
    const label = inner.replace(/\s+/g, " ").trim();
    return label || frame.attrs.datetime || "";
  }
  if (UNWRAP_TAGS.has(frame.name)) return inner;
  return inner;
}

function closeAnchor(inner: string, href: string): string {
  const only = inner.trim();
  const image = only.match(/^\u0000([01])\u0001([^\u0001]*)\u0001([^\u0001]*)\u0001([^\u0000]*)\u0000$/);
  if (image) return imageSentinel(image[1] === "1", image[2] ?? "", image[3] ?? "", href);
  if (only.includes("\u0000")) return inner;
  return mdLink(only, href);
}

function imageSentinel(compact: boolean, src: string, alt: string, href: string): string {
  const safe = safeUrl(src);
  if (!safe) return "";
  const label = alt.replace(/[\u0000\u0001]/g, "").trim();
  const link = safeUrl(href) ?? "";
  return `\u0000${compact ? "1" : "0"}\u0001${safe}\u0001${label}\u0001${link}\u0000`;
}

function mdLink(text: string, href: string): string {
  const safe = safeUrl(href);
  const label = text.replace(/\s+/g, " ").trim();
  if (!label) return "";
  if (!safe) return label;
  if (/^!\[[^\]]*\]\([^)]+\)$/.test(label)) return `[${label}](${safe})`;
  return `[${label.replace(/[\[\]]/g, "")}](${safe})`;
}

function wrap(text: string, mark: string): string {
  const value = text.trim();
  if (!value) return "";
  return `${mark}${value}${mark}`;
}

function markdownTable(rows: string[][]): string {
  const kept = rows.filter((row) => row.some((cell) => cell.trim()));
  if (kept.length === 0) return "";
  const width = kept.reduce((max, row) => Math.max(max, row.length), 0);
  const line = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => (row[index] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`;
  const head = line(kept[0] ?? []);
  const rule = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  const body = kept.slice(1).map(line);
  return `\n${[head, rule, ...body].join("\n")}\n`;
}

function nearest(stack: Frame[], name: string): Frame | null {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].name === name) return stack[i];
  }
  return null;
}

function nearestPicture(stack: Frame[]): Frame["picture"] {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i].picture) return stack[i].picture;
  }
  return null;
}

function inCell(stack: Frame[]): boolean {
  return stack.some((frame) => frame.name === "td" || frame.name === "th" || frame.name === "table");
}

function tiny(attrs: Attrs): boolean {
  const width = dimension(attrs.width);
  const height = dimension(attrs.height);
  if (width == null && height == null) return false;
  return (width == null || width <= 32) && (height == null || height <= 32);
}

function dimension(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d+(?:\.\d+)?)/.exec(value.trim());
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) ? number : null;
}

function firstUrl(value: string): string {
  const part = value.split(",")[0]?.trim() ?? "";
  return part.split(/\s+/)[0] ?? "";
}

function safeUrl(value: string): string | null {
  const url = value.trim();
  if (!/^https?:\/\//i.test(url)) return null;
  if (/[\s<>]/.test(url)) return null;
  return url;
}

function cleanup(text: string): string {
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function tokenize(input: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt < 0) {
      out.push({ kind: "text", text: input.slice(i) });
      break;
    }
    if (lt > i) out.push({ kind: "text", text: input.slice(i, lt) });
    if (input.startsWith("<!--", lt)) {
      const end = input.indexOf("-->", lt + 4);
      i = end < 0 ? input.length : end + 3;
      continue;
    }
    const closing = input.startsWith("</", lt);
    const start = lt + (closing ? 2 : 1);
    const end = input.indexOf(">", start);
    if (end < 0) {
      out.push({ kind: "text", text: input.slice(lt) });
      break;
    }
    let raw = input.slice(start, end).trim();
    const selfClose = raw.endsWith("/");
    if (selfClose) raw = raw.slice(0, -1).trim();
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9-]*)(?=$|[\s/])/.exec(raw);
    if (!nameMatch) {
      out.push({ kind: "text", text: input.slice(lt, end + 1) });
      i = end + 1;
      continue;
    }
    const name = nameMatch[1].toLowerCase();
    const attrs = parseAttrs(raw.slice(nameMatch[0].length));
    if (closing) out.push({ kind: "close", name });
    else out.push({ kind: "open", name, attrs, void: selfClose || VOID_TAGS.has(name) });
    i = end + 1;
  }
  return out;
}

function parseAttrs(raw: string): Attrs {
  const attrs: Attrs = {};
  const re = /([:@\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const match of raw.matchAll(re)) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    attrs[key] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (all, hex) => fromCode(Number.parseInt(hex, 16), all))
    .replace(/&#(\d+);/g, (all, num) => fromCode(Number(num), all))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function fromCode(code: number, fallback: string): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}
