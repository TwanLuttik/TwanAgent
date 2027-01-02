// Adapted from the desktop's dictation-cleanup.ts. Turns a raw transcript into text
// fit for a coding prompt. The patterns avoid lookbehind and Unicode property
// escapes, so they behave the same in Hermes as in Node.

export type CleanupOptions = {
  /** Language code or locale of the transcript. */
  language: string;
  /** Names worth spelling exactly, such as captains. */
  names?: readonly string[];
  /** Identifiers from the conversation. */
  project?: readonly string[];
  techWords?: boolean;
  spokenFormatting?: boolean;
  removeFillers?: boolean;
};

const LETTERS = "A-Za-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u1FFF\\u2C00-\\uD7FF\\uF900-\\uFDFF";
const ALNUM = `${LETTERS}0-9`;
const WORD = new RegExp(`[${ALNUM}]+`, "g");
const IS_ALNUM = new RegExp(`[${ALNUM}]`);
const IS_LETTER = new RegExp(`[${LETTERS}]`);
const FIRST_LETTER = new RegExp(`[${LETTERS}]`);
const capitalize = (text: string) => text.replace(FIRST_LETTER, (c) => c.toUpperCase());
const plainWords = (text: string) => text.toLowerCase().match(WORD) ?? [];

/** "useDictation", "use_dictation" and "HTTPServer" as lowercase words. */
export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

const isCamel = (name: string) => /^[A-Za-z][A-Za-z0-9]*$/.test(name) && /[a-z0-9][A-Z]|[A-Z][A-Z][a-z]/.test(name);
const isSnake = (name: string) => /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/.test(name);

/** Distinctive identifiers in the draft and recent messages, newest first. */
export function contextTerms(project: string, context: string): string[] {
  const out = new Map<string, string>();
  const add = (term: string) => {
    const clean = term.trim();
    const key = clean.toLowerCase();
    if (clean.length >= 4 && clean.length <= 40 && !out.has(key)) out.set(key, clean);
  };
  add(project);
  const seen = context.slice(-20000).match(/\b[A-Za-z][A-Za-z0-9_]{5,39}\b/g) ?? [];
  for (const word of seen.reverse()) {
    if (out.size > 40) break;
    if (isCamel(word) || isSnake(word)) add(word);
  }
  return [...out.values()];
}

/** What to tell the recognizer to expect. Apple advises at most 100 short phrases. */
export function recognitionHints(names: readonly string[], terms: readonly string[] = []): string[] {
  const out = new Map<string, string>();
  const add = (raw: string) => {
    const t = raw.replace(/\s+/g, " ").trim();
    const key = t.toLowerCase();
    if (t.length >= 2 && t.length <= 40 && !out.has(key) && out.size < 80) out.set(key, t);
  };
  names.forEach(add);
  add("TwanAgent");
  terms.slice(0, 20).forEach((t) => add(isCamel(t) || isSnake(t) ? nameWords(t).join(" ") : t));
  ["GitHub", "TypeScript", "Tailscale", "Kubernetes", "localhost", "API"].forEach(add);
  return [...out.values()];
}

// ---------------------------------------------------------------- fillers

const FILLERS: Record<string, string> = {
  en: "[Uu]h+m*|[Uu]mm*|[Ee]rm+|[Hh]mm+",
  nl: "[Uu]h+m*|[Ee]h+m*|[Ee]uh+|[Hh]mm+",
  de: "[Ää]hm*|[Öö]hm*|[Hh]mm+",
  fr: "[Ee]uh+m*|[Hh]eum+",
  es: "[Ee]hm+|[Mm]mm+",
};

const fillerEdge = (c: string | undefined) => !!c && (c === "-" || IS_ALNUM.test(c));

export function removeFillers(text: string, language: string): string {
  const filler = FILLERS[language];
  if (!filler) return text;
  const pattern = new RegExp(`(?:${filler})`, "g");
  let out = "";
  let at = 0;
  let lift = false;
  const take = (piece: string) => {
    if (!piece) return;
    out += lift ? capitalize(piece) : piece;
    lift = false;
  };
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    if (fillerEdge(text[start - 1]) || fillerEdge(text[end])) continue;
    const lead = /,?\s*$/.exec(text.slice(at, start))![0];
    const tail = /^(,|…|\.\.\.)?\s*/.exec(text.slice(end))!;
    take(text.slice(at, start - lead.length));
    at = end + tail[0].length;
    const starts = !out.trim() || /[.!?\n]\s*$/.test(out);
    const rest = text.slice(at);
    if (starts) {
      const first = match[0][0];
      if (first !== first.toLowerCase()) lift = true;
      const stop = /^[.!?]+\s*/.exec(rest);
      if (stop) at += stop[0].length;
      if (out && !/\s$/.test(out)) out += " ";
    } else if (!/^[.!?]/.test(rest) && rest) {
      out += lead.includes(",") && !tail[1] ? ", " : " ";
    }
    pattern.lastIndex = at;
  }
  take(text.slice(at));
  return out.replace(/[ \t]{2,}/g, " ").trim();
}

// ---------------------------------------------------------------- spoken formatting

/** After these, "new line" names a thing: "add a new line". */
const NAMING = /(?:^|\s)(?:a|an|the|each|every|any|another|this|that|one|per|no|of|brand|on|with|add|insert|een|de|het|elke|eine|die|der|jede|un|una|el|la)$/i;

const BREAKS: [string, string][] = [
  ["new paragraph|next paragraph|nieuwe alinea|nieuwe paragraaf|neuer absatz|nuevo p[aá]rrafo|nouveau paragraphe", "\n\n"],
  ["new line|next line|nieuwe regel|neue zeile|nueva l[ií]nea|nouvelle ligne", "\n"],
];

const wordEdge = (c: string | undefined) => !!c && (c === "_" || IS_ALNUM.test(c));

export function applySpokenFormatting(text: string): string {
  let out = text;
  for (const [phrases, gap] of BREAKS) {
    const pattern = new RegExp(`(?:${phrases})`, "gi");
    const source = out;
    let next = "";
    let at = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source))) {
      const start = match.index;
      const end = start + match[0].length;
      if (wordEdge(source[start - 1]) || wordEdge(source[end])) continue;
      const lead = /,?[ \t]*$/.exec(source.slice(at, start))![0];
      const comma = lead.startsWith(",");
      const before = source.slice(0, start - lead.length);
      if (!comma && NAMING.test(before.trimEnd())) continue;
      // "the next line of code" and "go to next line" style uses.
      if (/next line/i.test(match[0]) && !comma && before.trim() && !/[.!?]\s*$/.test(before)) continue;
      next += source.slice(at, start - lead.length) + gap;
      at = end + /^[,.;:]?[ \t]*/.exec(source.slice(end))![0].length;
      pattern.lastIndex = at;
    }
    out = next + source.slice(at);
  }
  if (out === text) return text;
  return out
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n(.)/g, (all, c: string) => (IS_LETTER.test(c) ? `\n${c.toUpperCase()}` : all));
}

// ---------------------------------------------------------------- names

type Rule = { to: string; words: number };

/** Replaces runs of spoken words found in `rules`, longest first. */
function replaceRuns(text: string, rules: Map<string, Rule>): string {
  if (!rules.size) return text;
  let longest = 1;
  for (const rule of rules.values()) longest = Math.max(longest, rule.words);
  const tokens: { word: string; start: number; end: number }[] = [];
  const scan = new RegExp(WORD.source, "g");
  let m: RegExpExecArray | null;
  while ((m = scan.exec(text))) tokens.push({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length });
  let out = "";
  let at = 0;
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i];
    const prev = text[first.start - 1];
    if (prev && (IS_ALNUM.test(prev) || /[_./@#$\\]/.test(prev))) continue;
    for (let n = Math.min(longest, tokens.length - i); n >= 1; n--) {
      const run = tokens.slice(i, i + n);
      const last = run[n - 1];
      const rule = rules.get(run.map((t) => t.word).join(" "));
      if (!rule) continue;
      if (run.some((t, j) => j > 0 && !/^(?: |-)$/.test(text.slice(run[j - 1].end, t.start)))) continue;
      const a = text[last.end];
      const b = text[last.end + 1];
      if (a === "_" || (a && b && /[./@\\]/.test(a) && IS_ALNUM.test(b))) continue;
      out += text.slice(at, first.start) + rule.to;
      at = last.end;
      i += n - 1;
      break;
    }
  }
  return out + text.slice(at);
}

function addRule(rules: Map<string, Rule>, words: string[], to: string) {
  const key = words.join(" ");
  if (words.length && !rules.has(key)) rules.set(key, { to, words: words.length });
}

/** Two-word names that read as ordinary phrases stay apart unless the user listed them. */
const PHRASES = new Set(["set up", "log in", "log out", "sign in", "sign up", "sign out", "check out", "check in", "drop down", "look up", "back up", "set down", "turn on", "turn off", "read me", "to do", "in line", "on line", "up date", "over view", "side bar", "work space", "work flow", "time out", "data base", "web site", "file name", "user name", "pass word", "is open", "on change", "on click", "get started", "getting started", "quick start", "release notes", "pull request", "pull requests", "new chat", "new file", "open file", "read file", "write file", "run command", "code review", "dark mode", "light mode", "home page", "landing page"]);

const TECH = [
  "Tailscale", "TwanAgent",
  "GitHub", "GitLab", "JavaScript", "TypeScript", "PostgreSQL", "MySQL", "SQLite", "MongoDB", "GraphQL", "Kubernetes",
  "macOS", "iOS", "iPadOS", "watchOS", "Xcode", "SwiftUI", "WebSocket", "WebSockets", "WebAssembly", "WebGL", "WebGPU",
  "OAuth", "OpenAI", "ChatGPT", "DevOps", "npm", "pnpm", "kubectl", "nginx", "localhost", "stdout", "stderr", "stdin",
  "JSON", "YAML", "TOML", "HTML", "CSS", "SCSS", "SQL", "HTTP", "HTTPS", "URL", "URLs", "URI", "API", "APIs", "CLI",
  "SDK", "SDKs", "SSH", "JWT", "CPU", "GPU", "GPUs", "UI", "UX", "DNS", "TCP", "UDP", "TLS", "SSL", "AWS", "GCP",
  "LLM", "LLMs", "MCP", "README", "gRPC", "XML", "CSV", "PDF", "SVG", "PNG", "JPEG", "UUID", "CRUD", "ORM", "CDN", "CORS",
  "CSRF", "XSS", "SaaS", "iPhone", "iPad", "MacBook", "YouTube", "LinkedIn", "PayPal", "WordPress", "PowerShell",
  "DynamoDB", "FastAPI", "PyTorch", "TensorFlow", "NumPy", "jQuery", "JetBrains", "IntelliJ", "ClickHouse", "DuckDB",
  "Tailwind", "Dockerfile", "Homebrew", "Tauri", "LeetCode", "eBPF", "tRPC", "SvelteKit",
];

/** Split spellings that are safe to join. */
const TECH_SPLIT: Record<string, string> = {
  "git hub": "GitHub", "git lab": "GitLab", "java script": "JavaScript", "type script": "TypeScript",
  "node js": "Node.js", "nodejs": "Node.js", "next js": "Next.js", "nextjs": "Next.js",
  "vue js": "Vue.js", "vuejs": "Vue.js", "react js": "React", "postgre sql": "PostgreSQL", "postgres sql": "PostgreSQL",
  "my sql": "MySQL", "mongo db": "MongoDB", "graph ql": "GraphQL", "mac os": "macOS", "web socket": "WebSocket",
  "web sockets": "WebSockets", "web assembly": "WebAssembly", "o auth": "OAuth", "open ai": "OpenAI",
  "chat gpt": "ChatGPT", "dev ops": "DevOps", "local host": "localhost", "vs code": "VS Code", "vscode": "VS Code",
  "ci cd": "CI/CD", "cube control": "kubectl", "kube control": "kubectl", "engine x": "nginx", "fast api": "FastAPI",
  "py torch": "PyTorch", "tensor flow": "TensorFlow", "j query": "jQuery", "power shell": "PowerShell",
  "swift ui": "SwiftUI", "x code": "Xcode", "you tube": "YouTube", "word press": "WordPress", "pay pal": "PayPal",
  "use effect": "useEffect", "use memo": "useMemo", "use ref": "useRef",
  "package json": "package.json", "ts config": "tsconfig", "tsconfig json": "tsconfig.json", "cargo toml": "Cargo.toml",
};

function techRules(language: string): Map<string, Rule> {
  const rules = new Map<string, Rule>();
  for (const [heard, to] of Object.entries(TECH_SPLIT)) addRule(rules, plainWords(heard), to);
  for (const term of TECH) {
    const words = plainWords(term);
    // "api" is bees in Italian and "ui" an onion in Dutch.
    if (words[0] === "api" && language === "it") continue;
    if (words[0] === "ui" && language !== "en") continue;
    if (words.length === 1) addRule(rules, words, term);
  }
  return rules;
}

function nameRules(names: readonly string[], project: readonly string[]): Map<string, Rule> {
  const rules = new Map<string, Rule>();
  const add = (raw: string, own: boolean) => {
    const term = raw.trim();
    const words = nameWords(term).flatMap(plainWords);
    if (!words.length || words.length > 6) return;
    const joined = words.join("");
    if (own) {
      // A lowercase or very short name would only disturb ordinary words.
      if (joined.length < 3 || term === term.toLowerCase()) return;
      addRule(rules, plainWords(term), term);
      addRule(rules, words, term);
      if (words.length > 1) addRule(rules, [joined], term);
      return;
    }
    if (!(isCamel(term) || isSnake(term)) || words.length < 2 || joined.length < 6) return;
    addRule(rules, [joined], term);
    if (words.every((w) => w.length >= 2) && !PHRASES.has(words.join(" "))) addRule(rules, words, term);
  };
  names.forEach((term) => add(term, true));
  project.forEach((term) => add(term, false));
  return rules;
}

/** "index dot ts" becomes "index.ts". */
function joinExtensions(text: string): string {
  return text.replace(/\b([A-Za-z0-9_-]+) dot (tsx|ts|jsx|js|rs|py|json|md|toml|yaml|yml|html|css|go|rb|sh|sql|txt|lock|env|com|io|dev)\b/gi, (_, name: string, ext: string) => `${name}.${ext.toLowerCase()}`);
}

export function cleanDictation(text: string, options: CleanupOptions): string {
  let out = text.trim();
  if (!out) return "";
  const language = options.language.toLowerCase().split(/[-_]/)[0];
  if (options.removeFillers) out = removeFillers(out, language);
  if (options.spokenFormatting) out = applySpokenFormatting(out);
  const own = nameRules(options.names ?? [], []);
  const project = nameRules([], options.project ?? []);
  out = replaceRuns(out, own);
  if (options.techWords) {
    const tech = techRules(language);
    for (const key of own.keys()) tech.delete(key);
    out = joinExtensions(replaceRuns(out, tech));
  }
  for (const key of own.keys()) project.delete(key);
  out = replaceRuns(out, project);
  return out.replace(/^[ \t]+|[ \t]+$/g, "");
}
