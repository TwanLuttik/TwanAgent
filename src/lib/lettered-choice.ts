export type LetteredOption = {
  letter: string;
  text: string;
};

export type LetteredChoice = {
  /** Reply text with the trailing lettered list removed. */
  lead: string;
  options: LetteredOption[];
};

const LABELED = /^(?:\*\*|__)([A-Za-z])[.)](?:\*\*|__)\s+(\S.*)$/;
const PLAIN = /^([A-Za-z])[.)]\s+(\S.*)$/;
const WRAPPED = /^(?:\*\*|__)([\s\S]+)(?:\*\*|__)$/;

function optionHeader(line: string): { letter: string; text: string } | null {
  let text = line.trim().replace(/^[-*+]\s+/, "");
  const wrapped = text.match(WRAPPED);
  if (wrapped?.[1]) text = wrapped[1].trim();
  const match = text.match(LABELED) ?? text.match(PLAIN);
  const letter = match?.[1];
  const body = match?.[2]?.replace(/(?:\*\*|__)$/, "").trim();
  if (!letter || !body) return null;
  return { letter: letter.toUpperCase(), text: body };
}

function fencedLines(lines: string[]): boolean[] {
  const fenced = new Array<boolean>(lines.length).fill(false);
  let marker = "";
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i]?.match(/^\s*(`{3,}|~{3,})/);
    const token = open?.[1] ?? "";
    if (token && !marker) {
      marker = token[0] === "~" ? "~" : "`";
      fenced[i] = true;
      continue;
    }
    if (marker) {
      fenced[i] = true;
      if (token.startsWith(marker)) marker = "";
    }
  }
  return fenced;
}

function withContinuation(header: string, below: string[]): string {
  return [header, ...below.slice().reverse()].join(" ").replace(/\s+/g, " ").trim();
}

/** A reply that ends in A, B, C… becomes buttons. Anything else stays plain text. */
export function letteredChoice(source: string): LetteredChoice | null {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const fenced = fencedLines(lines);
  const found: { letter: string; text: string; index: number }[] = [];
  const below: string[] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (fenced[i]) {
      if (found.length === 0) {
        if (!line.trim()) continue;
        return null;
      }
      break;
    }
    if (!line.trim()) continue;
    const header = optionHeader(line);
    if (header) {
      found.push({ letter: header.letter, text: withContinuation(header.text, below), index: i });
      below.length = 0;
      continue;
    }
    if (found.length === 0) return null;
    if (/^\s+\S/.test(line)) {
      below.push(line.trim());
      continue;
    }
    break;
  }

  if (found.length < 2) return null;
  found.reverse();
  for (let i = 0; i < found.length; i++) {
    const expect = String.fromCharCode("A".charCodeAt(0) + i);
    if (found[i]?.letter !== expect) return null;
  }
  const start = found[0]?.index ?? 0;
  return {
    lead: lines.slice(0, start).join("\n").trim(),
    options: found.map(({ letter, text }) => ({ letter, text })),
  };
}
