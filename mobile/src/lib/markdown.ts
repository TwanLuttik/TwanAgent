// A small markdown parser for chat text.

export type Span = { text: string; b?: boolean; i?: boolean; s?: boolean; code?: boolean; href?: string };
export type Block =
  | { t: "p"; spans: Span[] }
  | { t: "h"; level: number; spans: Span[] }
  | { t: "code"; text: string; lang: string }
  | { t: "quote"; blocks: Block[] }
  | { t: "li"; depth: number; marker: string; spans: Span[] }
  | { t: "table"; rows: Span[][][] }
  | { t: "hr" };

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|!?\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__(?!\w)|~~(?=\S)([\s\S]*?\S)~~|\*(?=[^\s*])([\s\S]*?[^\s*])\*|(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\\([\\`*_{}[\]()#+\-.!|>~])/g;

export function inline(src: string, base: Omit<Span, "text"> = {}): Span[] {
  const out: Span[] = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push({ ...base, text: plain });
    plain = "";
  };
  const re = new RegExp(INLINE.source, "g");
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    plain += src.slice(at, m.index);
    at = m.index + m[0].length;
    if (m[12] !== undefined) {
      plain += m[12];
      continue;
    }
    if (m[10] !== undefined) plain += m[9];
    flush();
    if (m[2] !== undefined) out.push({ ...base, text: m[2].trim() || m[2], code: true });
    else if (m[4] !== undefined) out.push(...inline(m[3] || m[4], { ...base, href: m[4] }));
    else if (m[5] !== undefined || m[6] !== undefined) out.push(...inline(m[5] ?? m[6], { ...base, b: true }));
    else if (m[7] !== undefined) out.push(...inline(m[7], { ...base, s: true }));
    else if (m[8] !== undefined) out.push(...inline(m[8], { ...base, i: true }));
    else if (m[10] !== undefined) out.push(...inline(m[10], { ...base, i: true }));
    else if (m[11] !== undefined) out.push({ ...base, text: m[11], href: m[11] });
  }
  plain += src.slice(at);
  flush();
  return out;
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([^`\s]*)/;
const HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => inline(c.trim()));

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let para: string[] = [];
  const end = () => {
    if (para.length) out.push({ t: "p", spans: inline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if (!line.trim()) {
      end();
    } else if ((m = FENCE.exec(line))) {
      end();
      const body: string[] = [];
      while (++i < lines.length && !lines[i].trim().startsWith(m[1])) body.push(lines[i]);
      out.push({ t: "code", text: body.join("\n"), lang: m[2] });
    } else if ((m = HEAD.exec(line))) {
      end();
      out.push({ t: "h", level: m[1].length, spans: inline(m[2]) });
    } else if (RULE.test(line)) {
      end();
      out.push({ t: "hr" });
    } else if (/^\s*>/.test(line)) {
      end();
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
      i--;
      out.push({ t: "quote", blocks: parseMarkdown(body.join("\n")) });
    } else if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && SEP.test(lines[i + 1])) {
      end();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
      i--;
      out.push({ t: "table", rows });
    } else if ((m = ITEM.exec(line))) {
      end();
      let body = m[3];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !ITEM.test(lines[i + 1]) && !FENCE.test(lines[i + 1])) body += "\n" + lines[++i].trim();
      let marker = /\d/.test(m[2]) ? m[2].replace(")", ".") : "•";
      const task = /^\[([ xX])\]\s+/.exec(body);
      if (task) {
        marker = task[1] === " " ? "☐" : "☑";
        body = body.slice(task[0].length);
      }
      out.push({ t: "li", depth: Math.min(4, Math.floor(m[1].replace(/\t/g, "  ").length / 2)), marker, spans: inline(body) });
    } else para.push(line.trim());
  }
  end();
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
