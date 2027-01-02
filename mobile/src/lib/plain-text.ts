import { parseMarkdown, type Block, type Span } from "./markdown.ts";

const spans = (list: Span[]) => list.map((s) => (s.href && s.href !== s.text && !s.href.endsWith(s.text) ? `${s.text} (${s.href})` : s.text)).join("");

function block(b: Block): string {
  switch (b.t) {
    case "p":
    case "h":
      return spans(b.spans);
    case "code":
      return b.text;
    case "quote":
      return join(b.blocks);
    case "li":
      return `${"  ".repeat(b.depth)}${b.marker} ${spans(b.spans)}`;
    case "table":
      return b.rows.map((r) => r.map(spans).join("\t")).join("\n");
    case "image":
      return b.alt;
    case "meta":
      return b.fields.map((f) => `${f.key}: ${f.value}`).join("\n");
    case "hr":
      return "———";
  }
}

function join(blocks: Block[]) {
  return blocks.map((b, i) => (i ? (b.t === "li" && blocks[i - 1].t === "li" ? "\n" : "\n\n") : "") + block(b)).join("");
}

/** Markdown as readable text that keeps its line breaks. */
export const readable = (src: string) => join(parseMarkdown(src)).trim() || src.trim();

/** Very long messages open folded. Cuts at a paragraph and never inside a code fence. */
export function opening(src: string, max = 2400): string | null {
  if (src.length <= max * 1.4) return null;
  const window = src.slice(0, max);
  let cut = window.lastIndexOf("\n\n");
  if (cut < max * 0.5) cut = window.lastIndexOf("\n");
  if (cut < max * 0.5) cut = max;
  let head = src.slice(0, cut).trimEnd();
  if ((head.match(/^\s*```/gm)?.length ?? 0) % 2) head += "\n```";
  return head;
}
