const WEB_TLDS = new Set(
  "com org net io ai app dev co ca uk us edu gov info biz me tv xyz gg ly it de fr nl se no fi es au nz jp kr in br mx za ie eu ch at be dk cz pt gl is int design cloud page site online store tech blog wiki news media software group world pro link email run pub host vc im pm id to".split(
    " ",
  ),
);

const BARE_URL =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{2,5})?(?:\/[^\s<>`]*)?/i;

/** Punctuation from prose that an autolink swallows. Text from here on is not part of the address. */
const PROSE_STOP = /[—–…“”‘’«»‹›【】「」『』（）〈〉《》，。、；：！？\u200b\u00a0]/;

/** Cuts an address found in plain text where the prose around it starts again. */
function trimUrl(raw: string): string {
  const stop = raw.search(PROSE_STOP);
  return trimTail(stop < 0 ? raw : raw.slice(0, stop)).core;
}

/** Splits an autolinked address from the prose stuck to its end. GFM already trimmed the usual punctuation. */
export function splitAutolink(raw: string): { core: string; rest: string } {
  const stop = raw.search(PROSE_STOP);
  if (stop < 0) return { core: raw, rest: "" };
  const { core } = trimTail(raw.slice(0, stop));
  return { core, rest: raw.slice(core.length) };
}

/**
 * Wrap bare domains such as quickbooks.intuit.com/path in autolinks.
 * Code, existing links, and filenames stay as they are.
 */
export function linkifyBareUrls(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const fence = fenceEnd(input, i);
    if (fence > i) {
      out += input.slice(i, fence);
      i = fence;
      continue;
    }
    const code = inlineCodeEnd(input, i);
    if (code > i) {
      out += input.slice(i, code);
      i = code;
      continue;
    }
    const link = markdownLinkEnd(input, i);
    if (link > i) {
      out += withScheme(input.slice(i, link));
      i = link;
      continue;
    }
    const auto = autolinkEnd(input, i);
    if (auto > i) {
      out += input.slice(i, auto);
      i = auto;
      continue;
    }
    const found = matchBareUrl(input, i);
    if (found) {
      out += `<https://${found.core}>${found.rest}`;
      i += found.rawLength;
      continue;
    }
    out += input[i];
    i++;
  }
  return out;
}

export type PlainPart = { text: string; href?: string };

/** Splits text that is shown as typed, such as a prompt, around its web addresses. */
export function plainTextLinks(input: string): PlainPart[] {
  const parts: PlainPart[] = [];
  let last = 0;
  for (const match of input.matchAll(/(?:https?:\/\/|(?<![\w@./-])github\.com\/)[^\s<>"`]+/gi)) {
    const core = trimUrl(match[0]);
    if (!/^(?:https?:\/\/)?[^/?#]+\.[a-z]{2,}|^https?:\/\/localhost/i.test(core)) continue;
    const at = match.index ?? 0;
    if (at > last) parts.push({ text: input.slice(last, at) });
    parts.push({ text: core, href: /^https?:/i.test(core) ? core.replace(/^[a-z]+/i, (s) => s.toLowerCase()) : `https://${core}` });
    last = at + core.length;
  }
  if (last < input.length) parts.push({ text: input.slice(last) });
  return parts;
}

/** When the link text is the URL itself, drop the scheme for display. */
export function bareUrlLabel(href: string, text: string): string | null {
  const strip = (value: string) => value.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const left = strip(text);
  const right = strip(href);
  if (!left || !right || left !== right) return null;
  return right;
}

/** `[PR](github.com/a/b)` has no scheme, so the browser would read it as a relative path. */
function withScheme(link: string): string {
  if (link.startsWith("!") || !link.endsWith(")")) return link;
  const labelEnd = skipWrapped(link, 0, "[", "]");
  if (link[labelEnd] !== "(") return link;
  const [, lead = "", dest = ""] = /^(\s*<?)([^\s>]+)/.exec(link.slice(labelEnd + 1, -1)) ?? [];
  // Only a destination with a path is surely a site. Bare `docs/setup.md` stays relative.
  if (!/^[^/:?#@\\]+\//.test(dest) || BARE_URL.exec(dest)?.[0] !== dest || !knownHost(hostOf(dest))) return link;
  const at = labelEnd + 1 + lead.length;
  return `${link.slice(0, at)}https://${link.slice(at)}`;
}

function matchBareUrl(input: string, i: number): { core: string; rest: string; rawLength: number } | null {
  const before = i > 0 ? (input[i - 1] ?? "") : "";
  if (before === "_") {
    // `_example.com_` is emphasis. `my_example.com` is one word.
    let start = i - 1;
    while (start >= 0 && input[start] === "_") start--;
    if (start >= 0 && /\w/.test(input[start] ?? "")) return null;
  } else if (/[\w@./-]/.test(before)) {
    return null;
  }
  if (!/[a-z0-9]/i.test(input[i] ?? "")) return null;
  const raw = BARE_URL.exec(input.slice(i))?.[0];
  if (!raw) return null;
  const core = trimUrl(raw);
  const rest = raw.slice(core.length);
  if (!core || !knownHost(hostOf(core))) return null;
  return { core, rest, rawLength: raw.length };
}

function hostOf(core: string): string {
  return (core.split(/[/?#]/)[0] ?? "").replace(/:\d+$/, "");
}

function knownHost(host: string): boolean {
  const name = host.toLowerCase();
  const labels = name.split(".");
  if (labels.length < 2) return false;
  if (labels.some((label) => label.length === 0 || label.length > 63)) return false;
  const tld = labels[labels.length - 1];
  return Boolean(tld && WEB_TLDS.has(tld));
}

function trimTail(raw: string): { core: string; rest: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1] ?? "";
    // `*`, `~`, and `_` close emphasis around the address, as in GFM.
    if (",.;:!?\"'”’*~_|\\".includes(ch) || (ch === "}" && !raw.slice(0, end).includes("{"))) {
      end--;
      continue;
    }
    const balanced =
      (ch === ")" && raw.slice(0, end).includes("(")) || (ch === "]" && raw.slice(0, end).includes("["));
    if ((ch === ")" || ch === "]") && !balanced) {
      end--;
      continue;
    }
    break;
  }
  return { core: raw.slice(0, end), rest: raw.slice(end) };
}

function fenceEnd(input: string, i: number): number {
  if (i > 0 && input[i - 1] !== "\n") return i;
  let j = i;
  let indent = 0;
  while (input[j] === " " && indent < 4) {
    j++;
    indent++;
  }
  if (indent > 3) return i;
  const marker = input[j];
  if (marker !== "`" && marker !== "~") return i;
  let count = 0;
  while (input[j + count] === marker) count++;
  if (count < 3) return i;
  j += count;
  while (j < input.length && input[j] !== "\n") j++;
  if (j < input.length) j++;
  while (j < input.length) {
    const line = j;
    let spaces = 0;
    while (input[j] === " " && spaces < 4) {
      j++;
      spaces++;
    }
    if (spaces < 4) {
      let close = 0;
      while (input[j + close] === marker) close++;
      if (close >= count) {
        let k = j + close;
        while (k < input.length && (input[k] === " " || input[k] === "\t")) k++;
        if (k === input.length || input[k] === "\n") return input[k] === "\n" ? k + 1 : k;
      }
    }
    const next = input.indexOf("\n", line);
    if (next < 0) return input.length;
    j = next + 1;
  }
  return input.length;
}

function inlineCodeEnd(input: string, i: number): number {
  if (input[i] !== "`") return i;
  let ticks = 0;
  while (input[i + ticks] === "`") ticks++;
  let k = i + ticks;
  while (k < input.length) {
    // A code span ends with its paragraph. A stray backtick must not swallow the rest.
    if (input[k] === "\n" && /^\r?\n[ \t]*\r?(?:\n|$)/.test(input.slice(k, k + 40))) return i;
    if (input[k] !== "`") {
      k++;
      continue;
    }
    let count = 0;
    while (input[k + count] === "`") count++;
    if (count === ticks) return k + count;
    k += count;
  }
  return i;
}

function autolinkEnd(input: string, i: number): number {
  if (input[i] !== "<") return i;
  const match = /^<(https?:\/\/[^>\s]+)>/i.exec(input.slice(i));
  return match ? i + match[0].length : i;
}

function markdownLinkEnd(input: string, i: number): number {
  let start = i;
  if (input[start] === "!" && input[start + 1] === "[") start++;
  if (input[start] !== "[") return i;
  const labelEnd = skipWrapped(input, start, "[", "]");
  if (labelEnd < 0) return i;
  if (input[labelEnd] === "(") {
    const destEnd = skipWrapped(input, labelEnd, "(", ")");
    return destEnd < 0 ? i : destEnd;
  }
  if (input[labelEnd] === "[") {
    const refEnd = skipWrapped(input, labelEnd, "[", "]");
    return refEnd < 0 ? i : refEnd;
  }
  return i;
}

function skipWrapped(input: string, i: number, open: string, close: string): number {
  if (input[i] !== open) return -1;
  let depth = 1;
  for (let k = i + 1; k < input.length; k++) {
    const ch = input[k];
    if (ch === "\\") {
      k++;
      continue;
    }
    if (ch === "`") {
      const end = inlineCodeEnd(input, k);
      if (end > k) {
        k = end - 1;
        continue;
      }
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return -1;
}
