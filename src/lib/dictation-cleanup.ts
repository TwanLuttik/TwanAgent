/** Turns a raw transcript into text fit for a coding prompt. No browser APIs. */

export type Replacement = { from: string; to: string };

export type CleanupOptions = {
  /** Language code of the transcript, or empty when unknown. */
  language?: string;
  /** The user's own terms. */
  vocabulary?: readonly string[];
  /** Names from the open project. */
  project?: readonly string[];
  replacements?: readonly Replacement[];
  techWords?: boolean;
  spokenFormatting?: boolean;
  removeFillers?: boolean;
};

const L = "[\\p{L}\\p{N}_]";
const BEFORE = `(?<!${L}|[./@#$\\\\-])`;
const AFTER = `(?!${L}|[._/@-][\\p{L}\\p{N}])`;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const capitalize = (text: string) => text.replace(/\p{L}/u, (c) => c.toUpperCase());

export function parseVocabulary(raw: string): string[] {
  return raw
    .split(/[,;\n]/)
    .map((term) => term.trim().replace(/\s+/g, " "))
    .filter(Boolean);
}

/** One `heard = written` or `heard -> written` per line. */
export function parseReplacements(raw: string): Replacement[] {
  const out: Replacement[] = [];
  for (const line of raw.split("\n")) {
    const match = /^(.+?)\s*(?:=>|->|→|=)\s*(.*)$/.exec(line.trim());
    const from = match?.[1]?.trim().replace(/\s+/g, " ");
    if (from) out.push({ from, to: match![2]!.trim() });
  }
  return out;
}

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

const SKIP_DIRS = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|target|patches|\.git|__snapshots__|fixtures)\//;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|rs|py|go|rb|java|kt|swift|c|h|cc|cpp|hpp|cs|php|vue|svelte|scala|dart|ex|exs|lua|zig|sh|sql|css|scss)$/i;
const COMMON = new Set(["index", "main", "utils", "util", "types", "test", "tests", "readme", "license", "config", "style", "styles", "package", "changelog"]);

/**
 * Distinctive names from a project, most useful first: the project, identifiers
 * in `context` (the draft and recent messages), then file names.
 */
export function projectVocabulary(project: string, files: readonly { path: string; name: string }[], context = ""): string[] {
  const out = new Map<string, string>();
  const add = (term: string) => {
    const clean = term.trim();
    const key = clean.toLowerCase();
    if (clean.length >= 4 && clean.length <= 40 && !COMMON.has(key) && !out.has(key)) out.set(key, clean);
  };
  add(project);
  const seen = context.slice(-20_000).match(/\b[A-Za-z][A-Za-z0-9_]{5,39}\b/g) ?? [];
  for (const word of seen.reverse()) {
    if (out.size > 60) break;
    if (isCamel(word) || isSnake(word)) add(word);
  }
  const ranked = files
    .slice(0, 5000)
    .filter((file) => CODE_FILE.test(file.name) && !SKIP_DIRS.test(file.path.replace(/\\/g, "/")))
    .map((file) => ({ stem: file.name.split(".")[0]!, depth: file.path.split(/[\\/]/).length }))
    .filter(({ stem }) => isCamel(stem) || isSnake(stem) || /^[A-Za-z]{6,}$/.test(stem))
    .sort((a, b) => Number(isCamel(b.stem)) - Number(isCamel(a.stem)) || a.depth - b.depth);
  for (const { stem } of ranked) {
    if (out.size >= 200) break;
    add(stem);
  }
  return [...out.values()];
}

/** The few names worth sending to the speech model. */
export function modelHints(terms: readonly string[]): string[] {
  return terms.filter((term) => isCamel(term) || isSnake(term) || term === terms[0]).slice(0, 20);
}

// ---------------------------------------------------------------- fillers

const ENGLISH_HINTS = new Set(["the", "and", "is", "to", "you", "can", "this", "that", "it", "please", "with", "what", "should", "we", "my", "of", "for"]);

function looksEnglish(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const hits = words.filter((word) => ENGLISH_HINTS.has(word)).length;
  return hits >= 2 && hits / words.length >= 0.15;
}

const FILLERS: Record<string, string> = {
  en: "[Uu]h+m*|[Uu]mm*|[Ee]rm+|[Hh]mm+",
  nl: "[Uu]h+m*|[Ee]h+m*|[Ee]uh+|[Hh]mm+",
  de: "[Ää]hm*|[Öö]hm*|[Hh]mm+",
  fr: "[Ee]uh+m*|[Hh]eum+",
  es: "[Ee]hm+|[Mm]mm+",
};

export function removeFillers(text: string, language: string): string {
  const code = language || (looksEnglish(text) ? "en" : "");
  const filler = FILLERS[code];
  if (!filler) return text;
  const pattern = new RegExp(`(,?\\s*)(?<![\\p{L}\\p{N}-])(?:${filler})(?![\\p{L}\\p{N}-])(,|…|\\.\\.\\.)?\\s*`, "gu");
  let out = "";
  let at = 0;
  let lift = false;
  const take = (piece: string) => {
    if (!piece) return;
    out += lift ? capitalize(piece) : piece;
    lift = false;
  };
  for (const match of text.matchAll(pattern)) {
    take(text.slice(at, match.index));
    at = match.index + match[0].length;
    const starts = !out.trim() || /[.!?\n]\s*$/.test(out);
    const rest = text.slice(at);
    if (starts) {
      if (/^\p{Lu}/u.test(match[0].replace(/^[,\s]+/, ""))) lift = true;
      const stop = /^[.!?]+\s*/.exec(rest);
      if (stop) at += stop[0].length;
      if (out && !/\s$/.test(out)) out += " ";
    } else if (/^[.!?]/.test(rest) || !rest) {
      // The sentence ends here.
    } else {
      out += match[1]!.includes(",") && !match[2] ? ", " : " ";
    }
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

export function applySpokenFormatting(text: string): string {
  let out = text;
  for (const [phrases, gap] of BREAKS) {
    const pattern = new RegExp(`(,?)[ \\t]*(?<!${L})(?:${phrases})(?!${L})[,.;:]?[ \\t]*`, "giu");
    const source = out;
    out = source.replace(pattern, (whole: string, comma: string, offset: number) => {
      const before = source.slice(0, offset);
      if (!comma && NAMING.test(before.trimEnd())) return whole;
      // "the next line of code" and "go to next line" style uses.
      if (/next line/i.test(whole) && !comma && before.trim() && !/[.!?]\s*$/.test(before)) return whole;
      return gap;
    });
  }
  if (out === text) return text;
  return out
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n(\p{Ll})/gu, (_, c: string) => `\n${c.toUpperCase()}`);
}

// ---------------------------------------------------------------- names

type Rule = { to: string; words: number };

const ruleKey = (words: readonly string[]) => words.join(" ");

/** Replaces runs of spoken words found in `rules`, longest first. */
function replaceRuns(text: string, rules: Map<string, Rule>): string {
  if (!rules.size) return text;
  const longest = Math.max(...[...rules.values()].map((rule) => rule.words));
  const tokens = [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));
  let out = "";
  let at = 0;
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i]!;
    if (/[\p{L}\p{N}_./@#$\\]/u.test(text[first.start - 1] ?? "")) continue;
    for (let n = Math.min(longest, tokens.length - i); n >= 1; n--) {
      const run = tokens.slice(i, i + n);
      const last = run[n - 1]!;
      if (run.some((t, j) => j > 0 && !/^(?: |-)$/.test(text.slice(run[j - 1]!.end, t.start)))) continue;
      if (/^(?:_|[./@\\][\p{L}\p{N}])/u.test(text.slice(last.end, last.end + 2))) continue;
      const rule = rules.get(ruleKey(run.map((t) => t.word)));
      if (!rule) continue;
      out += text.slice(at, first.start) + rule.to;
      at = last.end;
      i += n - 1;
      break;
    }
  }
  return out + text.slice(at);
}

function addRule(rules: Map<string, Rule>, words: string[], to: string) {
  const key = ruleKey(words);
  if (words.length && !rules.has(key)) rules.set(key, { to, words: words.length });
}

const plainWords = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Two-word names that read as ordinary phrases stay apart unless the user listed them. */
const PHRASES = new Set(["set up", "log in", "log out", "sign in", "sign up", "sign out", "check out", "check in", "drop down", "look up", "back up", "set down", "turn on", "turn off", "read me", "to do", "in line", "on line", "up date", "over view", "side bar", "work space", "work flow", "time out", "data base", "web site", "file name", "user name", "pass word", "is open", "on change", "on click", "get started", "getting started", "quick start", "release notes", "pull request", "pull requests", "new chat", "new file", "open file", "read file", "write file", "run command", "code review", "dark mode", "light mode", "home page", "landing page"]);

const TECH = [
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

function nameRules(vocabulary: readonly string[], project: readonly string[]): Map<string, Rule> {
  const rules = new Map<string, Rule>();
  const add = (term: string, own: boolean) => {
    const words = nameWords(term).flatMap(plainWords);
    if (!words.length || words.length > 6) return;
    const joined = words.join("");
    const compound = isCamel(term) || isSnake(term);
    if (own) {
      addRule(rules, plainWords(term), term);
      addRule(rules, words, term);
      addRule(rules, [joined], term);
      return;
    }
    if (!compound || words.length < 2 || joined.length < 6) return;
    addRule(rules, [joined], term);
    if (words.every((w) => w.length >= 2) && !PHRASES.has(words.join(" "))) addRule(rules, words, term);
  };
  vocabulary.forEach((term) => add(term, true));
  project.forEach((term) => add(term, false));
  return rules;
}

export function applyReplacements(text: string, replacements: readonly Replacement[]): string {
  if (!replacements.length) return text;
  const sorted = [...replacements].sort((a, b) => b.from.length - a.from.length);
  const table = new Map(sorted.map((r) => [r.from.toLowerCase(), r.to]));
  const body = sorted.map((r) => r.from.split(" ").map(escape).join("\\s+")).join("|");
  return text
    .replace(new RegExp(`${BEFORE}(?:${body})${AFTER}`, "giu"), (hit) => table.get(hit.toLowerCase().replace(/\s+/g, " ")) ?? hit)
    .replace(/[ \t]{2,}/g, " ");
}

/** "index dot ts" becomes "index.ts". */
function joinExtensions(text: string): string {
  return text.replace(/\b([A-Za-z0-9_-]+) dot (tsx|ts|jsx|js|rs|py|json|md|toml|yaml|yml|html|css|go|rb|sh|sql|txt|lock|env|com|io|dev)\b/gi, (_, name: string, ext: string) => `${name}.${ext.toLowerCase()}`);
}

export function cleanDictation(text: string, options: CleanupOptions): string {
  let out = text.trim();
  if (!out) return "";
  const language = (options.language ?? "").toLowerCase().split("-")[0]!;
  if (options.removeFillers) out = removeFillers(out, language);
  if (options.spokenFormatting) out = applySpokenFormatting(out);
  const own = nameRules(options.vocabulary ?? [], []);
  const project = nameRules([], options.project ?? []);
  out = replaceRuns(out, own);
  if (options.techWords) {
    const tech = techRules(language || (looksEnglish(out) ? "en" : ""));
    for (const key of own.keys()) tech.delete(key);
    out = joinExtensions(replaceRuns(out, tech));
  }
  for (const key of own.keys()) project.delete(key);
  out = replaceRuns(out, project);
  out = applyReplacements(out, options.replacements ?? []);
  return out.replace(/^[ \t]+|[ \t]+$/g, "");
}

/** Short dictations are already tidy. */
export function worthRewriting(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return words >= 8 || (words < 3 && text.length > 40);
}

/** The quickest effort a model offers. */
export function rewriteEffort(efforts: readonly { id: string }[]): string {
  for (const id of ["none", "minimal", "low"]) if (efforts.some((e) => e.id === id)) return id;
  return "";
}
