import { folderName, projectKey } from "./project-rows.ts";
import { formatRelativeAge } from "./relative-time.ts";

/** Macros: fixed sequences of steps the app runs without an agent. Mirrors `captain_macros.rs`. */

export const RUN_MACRO = "run_macro";
export const PROPOSE_MACRO = "propose_macro";

export type MacroStepType = "shell" | "script" | "edit" | "commit" | "ai";
export type MacroParamType = "string" | "bool" | "choice";
export type MacroVars = Record<string, string>;

export type MacroParam = {
  name: string;
  type: MacroParamType;
  /** Null makes a string parameter required. */
  default: string | null;
  description: string;
  choices: string[];
};

export type MacroEdit = { path: string; find: string; replace: string; replace_all: boolean };

export type MacroStep = {
  type: MacroStepType;
  title: string;
  /** Seconds. Zero picks a default. */
  timeout: number;
  output: string;
  skip_if: string;
  skip_var: string;
  safe_to_repeat: boolean;
  retries: number;
  retry_delay: number;
  /** In a project group, the member project this step runs in. */
  repo?: string;
  command: string;
  script: string;
  path: string;
  interpreter: string;
  args: string[];
  edits: MacroEdit[];
  message: string;
  prompt: string;
  input: string;
  input_command: string;
  input_limit: number;
};

export type Macro = {
  id: string;
  name: string;
  /** When to use it. */
  description: string;
  project: string;
  params: MacroParam[];
  steps: MacroStep[];
  /** Captain that proposed it. Empty when the user made it. */
  created_by: string;
  ask_first: boolean;
  created_at: number;
  updated_at: number;
  revision: number;
};

export type MacroRunStatus = "waiting" | "running" | "done" | "failed" | "stopped" | "interrupted" | "declined";
export type MacroStepStatus = "pending" | "running" | "done" | "skipped" | "failed" | "stopped" | "interrupted";

export type MacroStepRun = {
  title: string;
  type: MacroStepType;
  detail: string;
  status: MacroStepStatus;
  started_at: number;
  duration_ms: number;
  attempts: number;
  output: string;
  error: string;
  tokens: number;
  /** Done by the run this one resumed. */
  carried: boolean;
  /** Everything the step will run, while it waits for approval. */
  full?: string;
};

export type MacroRun = {
  id: string;
  macro_id: string;
  name: string;
  project: string;
  revision: number;
  status: MacroRunStatus;
  started_by: "user" | "captain";
  captain_id: string;
  wake: boolean;
  goal: string;
  params: MacroVars;
  vars: MacroVars;
  steps: MacroStepRun[];
  error: string;
  started_at: number;
  ended_at: number;
  tokens: number;
  resumed_from: string;
  /** `retried`, `builder`, `dismissed`, or empty. */
  resolution: string;
  /** Waiting for approval of the next step alone. */
  asking_step?: boolean;
  spec?: Partial<Macro>;
};

export type MacroProposal = {
  id: string;
  captain_id: string;
  /** While pending, `draft.id` names the macro a change is for. */
  draft: Macro;
  reason: string;
  permissions: string[];
  status: "pending" | "created" | "dismissed";
  macro_id: string;
  created_at: number;
};

export type MacroBoard = {
  loaded: boolean;
  macros: Macro[];
  proposals: MacroProposal[];
  /** Newest first. */
  runs: MacroRun[];
  error: string;
};

export type MacroReply = { macros?: Macro[]; proposals?: MacroProposal[]; runs?: MacroRun[] };

export const EMPTY_MACROS: MacroBoard = { loaded: false, macros: [], proposals: [], runs: [], error: "" };

// ---------- Kinds ----------

export const STEP_TYPES: { type: MacroStepType; label: string; icon: string; about: string }[] = [
  { type: "shell", label: "Shell", icon: "terminal", about: "Runs a command. A non-zero exit fails the step." },
  { type: "script", label: "Script", icon: "chevron.left.forwardslash.chevron.right", about: "Runs a stored script or a file in the project." },
  { type: "edit", label: "Edit files", icon: "pencil", about: "Exact find and replace. A missing match fails the step." },
  { type: "commit", label: "Commit", icon: "arrow.triangle.branch", about: "Stages all changes and commits them." },
  { type: "ai", label: "AI", icon: "sparkles", about: "One model call, no tools." },
];

export function stepType(type: string) {
  return STEP_TYPES.find((row) => row.type === type) ?? STEP_TYPES[0];
}

export const SKIP_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Never" },
  { value: "clean", label: "Working tree is clean" },
  { value: "dirty", label: "Working tree has changes" },
  { value: "empty", label: "Variable is empty" },
  { value: "not_empty", label: "Variable is set" },
  { value: "true", label: "Variable is true" },
  { value: "false", label: "Variable is false" },
];

export const skipNeedsVar = (skip: string) => ["empty", "not_empty", "true", "false"].includes(skip);
export const canRepeat = (type: string) => type !== "commit" && type !== "edit";
export const defaultTimeout = (type: string) => (type === "ai" || type === "commit" ? 180 : type === "edit" ? 30 : 600);

export function permissionLook(name: string): { icon: string; tone: "" | "ai" | "warn" } {
  switch (name) {
    case "Shell":
      return { icon: "terminal", tone: "" };
    case "Edits":
      return { icon: "pencil", tone: "" };
    case "Commits":
      return { icon: "arrow.triangle.branch", tone: "" };
    case "Model call":
      return { icon: "sparkles", tone: "ai" };
    default:
      return { icon: "arrow.up", tone: "warn" };
  }
}

// ---------- Drafts ----------

export const blankEdit = (): MacroEdit => ({ path: "", find: "", replace: "", replace_all: false });
export const blankParam = (): MacroParam => ({ name: "", type: "string", default: null, description: "", choices: [] });

export function blankStep(type: MacroStepType = "shell"): MacroStep {
  return {
    type,
    title: "",
    timeout: 0,
    output: type === "ai" ? "message" : "",
    skip_if: "",
    skip_var: "",
    safe_to_repeat: false,
    retries: 0,
    retry_delay: 0,
    command: "",
    script: "",
    path: "",
    interpreter: "",
    args: [],
    edits: type === "edit" ? [blankEdit()] : [],
    message: "",
    prompt: "",
    input: "",
    input_command: "",
    input_limit: 0,
  };
}

export function blankMacro(project: string): Macro {
  return { id: "", name: "", description: "", project, params: [], steps: [blankStep()], created_by: "", ask_first: false, created_at: 0, updated_at: 0, revision: 0 };
}

/** Switch a step's type, keeping what still applies. */
export function retypeStep(step: MacroStep, type: MacroStepType): MacroStep {
  const next = { ...step, type };
  if (step.timeout === defaultTimeout(step.type)) next.timeout = 0;
  if (type === "edit" && !step.edits.length) next.edits = [blankEdit()];
  if (type === "ai" && !step.output) next.output = "message";
  if (!canRepeat(type)) Object.assign(next, { safe_to_repeat: false, retries: 0, retry_delay: 0 });
  return next;
}

export function moveItem<T>(rows: readonly T[], from: number, to: number): T[] {
  const out = [...rows];
  if (from < 0 || from >= out.length || to < 0 || to >= out.length || from === to) return out;
  const [row] = out.splice(from, 1);
  out.splice(to, 0, row);
  return out;
}

const varName = (raw: string) => raw.trim().replace(/^\{+/, "").replace(/\}+$/, "").trim();
export const validVar = (name: string) => /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(name);

/** Variables a step at `index` can read. */
export function varsBefore(draft: Pick<Macro, "params" | "steps">, index: number): string[] {
  const out: string[] = [];
  for (const raw of [...draft.params.map((p) => p.name), ...draft.steps.slice(0, index).map((s) => s.output)]) {
    const name = varName(raw);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

export const splitChoices = (text: string) => text.split(",").map((c) => c.trim()).filter(Boolean);
export const splitArgs = (text: string) => text.split("\n").filter((line) => line.trim());

/** The draft as the backend takes it. */
export function cleanDraft(draft: Macro): Macro {
  return {
    ...draft,
    name: draft.name.trim(),
    description: draft.description.trim(),
    params: draft.params.map((p) => {
      const choices = p.type === "choice" ? [...new Set(p.choices.map((c) => c.trim()).filter(Boolean))] : [];
      let value = p.default?.trim() ? p.default.trim() : null;
      if (p.type === "bool") value = value === "true" ? "true" : "false";
      if (p.type === "choice" && (!value || !choices.includes(value))) value = choices[0] ?? null;
      return { ...p, name: varName(p.name), choices, default: value };
    }),
    steps: draft.steps.map((s) => {
      const repeat = canRepeat(s.type) && s.safe_to_repeat;
      return {
        ...s,
        output: varName(s.output),
        skip_var: skipNeedsVar(s.skip_if) ? s.skip_var : "",
        safe_to_repeat: repeat,
        retries: repeat ? s.retries : 0,
        retry_delay: repeat && s.retries ? s.retry_delay : 0,
        args: s.args.filter((a) => a.trim()),
      };
    }),
  };
}

/** The first thing missing before a draft can be saved. The backend checks the rest. */
export function draftProblem(draft: Macro): { text: string; step: number } | null {
  const say = (text: string, step = -1) => ({ text, step });
  if (!draft.name.trim()) return say("Give the macro a name.");
  if (!draft.project.trim()) return say("Choose a project.");
  const seen = new Set<string>();
  for (const p of draft.params) {
    const name = varName(p.name);
    if (!name) return say("Every parameter needs a name.");
    if (!validVar(name)) return say(`"${name}" isn't a valid parameter name. Use letters, digits, and _.`);
    if (seen.has(name.toLowerCase())) return say(`The parameter ${name} appears twice.`);
    seen.add(name.toLowerCase());
    if (p.type === "choice" && !p.choices.some((c) => c.trim())) return say(`${name} needs at least one choice.`);
  }
  if (!draft.steps.length) return say("Add at least one step.");
  for (const [i, s] of draft.steps.entries()) {
    const at = (text: string) => say(`Step ${i + 1}: ${text}`, i);
    const output = varName(s.output);
    if (s.type === "shell" && !s.command.trim()) return at("enter a command.");
    if (s.type === "script" && !s.script.trim() && !s.path.trim()) return at("enter a script or a path.");
    if (s.type === "edit" && (!s.edits.length || s.edits.some((e) => !e.path.trim() || !e.find))) return at("every edit needs a file and text to find.");
    if (s.type === "commit" && !s.message.trim()) return at("enter a commit message.");
    if (s.type === "ai" && !s.prompt.trim()) return at("enter a prompt.");
    if (s.type === "ai" && !output) return at("name the output variable.");
    if (output && !validVar(output)) return at(`"${output}" isn't a valid variable name.`);
    if (skipNeedsVar(s.skip_if) && !varsBefore(draft, i).includes(s.skip_var)) return at("choose a variable for the skip condition.");
  }
  return null;
}

// ---------- Describing ----------

const firstLine = (text: string) => text.split("\n").find((line) => line.trim() && !line.startsWith("#!"))?.trim() ?? "";
const lastLine = (text: string) => text.trim().split("\n").reverse().find((line) => line.trim())?.trim() ?? "";

export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** One line on what a step does. */
export function stepDetail(s: MacroStep): string {
  switch (s.type) {
    case "shell":
      return firstLine(s.command);
    case "script":
      return s.path ? [s.path, ...s.args].join(" ").trim() : firstLine(s.script);
    case "edit": {
      const files = [...new Set(s.edits.map((e) => e.path).filter(Boolean))];
      return files.length > 1 ? `${files.length} files: ${files.join(", ")}` : (files[0] ?? "");
    }
    case "commit":
      return firstLine(s.message);
    default:
      return firstLine(s.prompt);
  }
}

/** Everything a step would do, for someone deciding whether to allow it. */
export function stepFull(s: MacroStep): string {
  switch (s.type) {
    case "shell":
      return s.command;
    case "script":
      return [s.interpreter ? `# ${s.interpreter}` : "", s.path || s.script, s.args.length ? `Arguments: ${s.args.join(" ")}` : ""].filter(Boolean).join("\n");
    case "edit":
      return s.edits.map((e) => `${e.path}${e.replace_all ? " (every match)" : ""}\n- ${e.find}\n+ ${e.replace}`).join("\n\n");
    case "commit":
      return s.message;
    default:
      return [s.prompt, s.input ? `Input: ${s.input}` : "", s.input_command ? `Input from: ${s.input_command}` : ""].filter(Boolean).join("\n\n");
  }
}

/** Conditions and extras of a step. */
export function stepNotes(s: MacroStep): string[] {
  const notes: string[] = [];
  const skip: Record<string, string> = {
    clean: "skipped if clean",
    dirty: "skipped if there are changes",
    empty: `skipped if ${s.skip_var} is empty`,
    not_empty: `skipped if ${s.skip_var} is set`,
    true: `skipped if ${s.skip_var}`,
    false: `skipped if not ${s.skip_var}`,
  };
  if (s.repo) notes.push(`in ${s.repo}`);
  if (skip[s.skip_if]) notes.push(skip[s.skip_if]);
  if (s.retries > 0) notes.push(`up to ${s.retries + 1} tries`);
  if (s.output) notes.push(`→ {${s.output}}`);
  return notes;
}

/** Split text around `{placeholders}`. */
export function templateParts(text: string): { text: string; variable: boolean }[] {
  const out: { text: string; variable: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(/(\$?)\{[A-Za-z_][A-Za-z0-9_]{0,39}\}/g)) {
    if (match[1]) continue;
    if (match.index > last) out.push({ text: text.slice(last, match.index), variable: false });
    out.push({ text: match[0], variable: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), variable: false });
  return out;
}

export function paramLabel(p: MacroParam): string {
  const kind = p.type === "choice" ? p.choices.join(" | ") : p.type === "bool" ? "on/off" : "text";
  return `${kind} · ${p.default ? `default ${p.default}` : "required"}`;
}

export function macroSummary(m: Macro): string {
  const count = m.steps.length === 1 ? stepType(m.steps[0].type).label : plural(m.steps.length, "step");
  const about = m.description.trim() || (m.steps.length === 1 ? stepDetail(m.steps[0]) : m.steps.map((s) => s.title).join(", "));
  return about ? `${count} · ${about}` : count;
}

// ---------- Running ----------

export function startValues(params: readonly MacroParam[]): MacroVars {
  return Object.fromEntries(params.map((p) => [p.name, p.default ?? (p.type === "bool" ? "false" : p.type === "choice" ? (p.choices[0] ?? "") : "")]));
}

export function missingParams(params: readonly MacroParam[], values: MacroVars): string[] {
  return params.filter((p) => p.type === "string" && !p.default && !(values[p.name] ?? "").trim()).map((p) => p.name);
}

export const isLive = (run: Pick<MacroRun, "status">) => run.status === "running" || run.status === "waiting";
export const canResume = (run: Pick<MacroRun, "status" | "resolution">) =>
  ["failed", "stopped", "interrupted"].includes(run.status) && run.resolution !== "retried" && run.resolution !== "builder";
/** A failure nobody has dealt with yet. */
export const needsAction = (run: Pick<MacroRun, "status" | "resolution">) => (run.status === "failed" || run.status === "interrupted") && !run.resolution;

const finished = (s: MacroStepRun) => s.status === "done" || s.status === "skipped";

export function runProgress(run: Pick<MacroRun, "steps">): { done: number; total: number; at: number } {
  const total = run.steps.length;
  const next = run.steps.findIndex((s) => !finished(s));
  return { done: run.steps.filter(finished).length, total, at: next < 0 ? total : next };
}

export function formatTook(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}s`;
  const sec = Math.round(safe / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return `${n} tokens`;
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k tokens`;
}

export function agoLabel(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const ago = formatRelativeAge(new Date(ms).toISOString(), now);
  return ago === "now" ? "just now" : `${ago} ago`;
}

export const RUN_WORD: Record<MacroRunStatus, string> = {
  waiting: "Needs approval",
  running: "Running",
  done: "Succeeded",
  failed: "Failed",
  stopped: "Stopped",
  interrupted: "Interrupted",
  declined: "Declined",
};

export function runHeadline(run: MacroRun, now = Date.now()): string {
  const { done, total, at } = runProgress(run);
  const step = run.steps[at]?.title;
  const took = formatTook((run.ended_at || now) - run.started_at);
  switch (run.status) {
    case "waiting":
      return run.asking_step && step ? `Waiting for your approval of ${step}` : "Waiting for your approval";
    case "running":
      return `Step ${Math.min(at + 1, total)} of ${total} · ${took}`;
    case "done":
      return `Finished in ${took}`;
    case "failed":
      return step ? `Failed at ${step}` : "Failed";
    case "declined":
      return "Declined";
    default:
      return `${RUN_WORD[run.status] ?? run.status} after ${done} of ${total}`;
  }
}

/** What already happened before a run stopped. */
export function alreadyDone(run: Pick<MacroRun, "steps">): string {
  const done = run.steps.filter((s) => s.status === "done").map((s) => s.title);
  if (!done.length) return "No steps were completed.";
  return `Already done: ${done.join(", ")}.`;
}

export const RESOLUTION: Record<string, string> = { retried: "Retried", builder: "Handed to a builder", dismissed: "" };

/** A short result beside a finished step. */
export function stepAside(s: MacroStepRun): string {
  if (s.status === "skipped") return s.output.replace(/^Skipped:\s*/, "") || "Skipped";
  if (s.status === "pending") return s.detail;
  if (s.status !== "done") return s.status === "running" && s.attempts > 1 ? `Attempt ${s.attempts}` : "";
  if (s.type === "ai") return "";
  const line = s.type === "commit" || s.type === "edit" ? firstLine(s.output) : lastLine(s.output);
  return line.slice(0, 200) || s.detail;
}

// ---------- Compact card ----------

/** `folded` is one line, `compact` shows one step, `full` shows every step. */
export type RunView = "folded" | "compact" | "full";

/**
 * How much of a run its card shows. `watched` means the card saw the run live,
 * so it keeps its compact shape when the run ends. `folded` folds runs that
 * were already over.
 */
export function runView(run: Pick<MacroRun, "status" | "resolution">, { toggled, watched, folded }: { toggled: boolean | null; watched: boolean; folded: boolean }): RunView {
  if (run.status === "waiting") return "full";
  if (toggled) return "full";
  if (run.status === "running" || needsAction(run)) return "compact";
  if (toggled === false) return watched ? "compact" : "folded";
  return watched ? "compact" : folded ? "folded" : "full";
}

const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** The newest line of output that says something. */
export function liveLine(output: string): string {
  const lines = output.slice(-2000).replace(ESCAPES, "").split(/[\r\n]+/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (/[\p{L}\p{N}]/u.test(line)) return line.slice(0, 200);
  }
  return "";
}

export type RunFocus = {
  /** Index of the step shown, or -1. */
  index: number;
  status: MacroStepStatus;
  title: string;
  /** `Attempt 2`, `Retrying`, or empty. */
  retry: string;
  line: string;
  tone: "" | "warn" | "code";
  /** Epoch ms the step's clock runs from, or 0. */
  since: number;
};

function waitingLine(s: MacroStepRun): Pick<RunFocus, "line" | "tone"> {
  if (s.type === "ai") return { line: "Asking the model…", tone: "" };
  return { line: firstLine(s.detail), tone: s.type === "shell" || s.type === "script" ? "code" : "" };
}

/** The one step a compact card shows. Between steps that is the next one. */
export function runFocus(run: Pick<MacroRun, "status" | "steps">): RunFocus {
  const { at } = runProgress(run);
  const s = run.steps[at] as MacroStepRun | undefined;
  const base = { index: s ? at : -1, status: s?.status ?? "done", title: s?.title ?? "", retry: "", line: "", tone: "" as const, since: 0 };
  if (run.status === "running") {
    if (!s) return { ...base, status: "running", title: "Finishing up…" };
    if (s.status !== "running") return { ...base, status: "running", ...waitingLine(s) };
    const retry = s.error ? "Retrying" : s.attempts > 1 ? `Attempt ${s.attempts}` : "";
    const now = { ...base, retry, since: s.started_at };
    if (s.error) return { ...now, line: s.error.replace(/\s+/g, " ").trim().slice(0, 300), tone: "warn" };
    const line = liveLine(s.output);
    return line ? { ...now, line, tone: s.type === "ai" ? "" : "code" } : { ...now, ...waitingLine(s) };
  }
  if (s) return { ...base, line: s.error };
  // Over and nothing left: the last step that did something.
  let index = run.steps.length - 1;
  while (index >= 0 && run.steps[index].status !== "done") index--;
  const last = run.steps[index];
  if (!last) return { ...base, status: "skipped", title: run.steps.length ? "Every step was skipped" : "Nothing to run" };
  const line = last.type === "ai" ? firstLine(last.output).slice(0, 200) : last.type === "commit" || last.type === "edit" ? stepAside(last) : liveLine(last.output) || last.detail;
  return { ...base, index, status: "done", title: last.title, line };
}

/** `alreadyDone` in a few words, for long runs. */
export function doneSoFar(run: Pick<MacroRun, "steps">): string {
  const done = run.steps.filter((s) => s.status === "done").length;
  return done > 3 ? `${done} steps were completed.` : alreadyDone(run);
}

/** Each step's state on the progress track. Between steps the next one is already current. */
export function trackStates(run: Pick<MacroRun, "status" | "steps">): MacroStepStatus[] {
  const { at } = runProgress(run);
  return run.steps.map((s, i) => (run.status === "running" && i === at && s.status === "pending" ? "running" : s.status));
}

/**
 * When the track draws a node per step: `always`, from a width up (`md`, `lg`,
 * `xl`), or `never`, which condenses it into a bar.
 */
export function trackFit(total: number): "always" | "md" | "lg" | "xl" | "never" {
  if (total < 2) return "never";
  if (total <= 7) return "always";
  if (total <= 10) return "md";
  if (total <= 14) return "lg";
  return total <= 24 ? "xl" : "never";
}

// ---------- Board ----------

const newest = (a: MacroRun, b: MacroRun) => b.started_at - a.started_at;

export function readBoard(replies: readonly (MacroReply | null | undefined)[], error = ""): MacroBoard {
  const unique = <T extends { id: string }>(rows: T[]) => [...new Map(rows.map((row) => [row.id, row])).values()];
  return {
    loaded: true,
    macros: unique(replies.flatMap((r) => r?.macros ?? [])),
    proposals: unique(replies.flatMap((r) => r?.proposals ?? [])).sort((a, b) => b.created_at - a.created_at),
    runs: unique(replies.flatMap((r) => r?.runs ?? [])).sort(newest),
    error,
  };
}

/** A run that ended never goes back to running because of a late update. */
export function newerRun(held: MacroRun | undefined, next: MacroRun): MacroRun {
  return held && !isLive(held) && isLive(next) ? held : next;
}

export function withRun(runs: readonly MacroRun[], run: MacroRun): MacroRun[] {
  const held = runs.find((row) => row.id === run.id);
  if (!held) return [run, ...runs].sort(newest);
  const next = newerRun(held, run);
  return runs.map((row) => (row.id === run.id ? next : row));
}

export function lastRun(runs: readonly MacroRun[], macroId: string): MacroRun | undefined {
  let found: MacroRun | undefined;
  for (const run of runs) if (run.macro_id === macroId && (!found || run.started_at > found.started_at)) found = run;
  return found;
}

export const sameProject = (a: string, b: string) => Boolean(a) && Boolean(b) && projectKey(a) === projectKey(b);

export function groupMacros(macros: readonly Macro[], query = "", nameOf: (path: string) => string = folderName): { project: string; name: string; macros: Macro[] }[] {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, { project: string; name: string; macros: Macro[] }>();
  for (const m of macros) {
    const key = projectKey(m.project);
    const name = nameOf(m.project);
    if (needle && !`${m.name} ${m.description} ${name}`.toLowerCase().includes(needle)) continue;
    const group = groups.get(key) ?? { project: m.project, name, macros: [] };
    group.macros.push(m);
    groups.set(key, group);
  }
  const order = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  return [...groups.values()].map((g) => ({ ...g, macros: g.macros.sort((a, b) => order(a.name, b.name)) })).sort((a, b) => order(a.name, b.name));
}

/** What one captain made and proposed. */
export function captainMacros(board: Pick<MacroBoard, "macros" | "proposals">, id: string) {
  return {
    macros: board.macros.filter((m) => m.created_by === id),
    proposals: board.proposals.filter((p) => p.captain_id === id && p.status === "pending"),
  };
}

// ---------- Transcript ----------

/** The run or proposal a tool result points at. */
export function macroCall(tool: string, result: string): { what: "run" | "proposal"; id: string; name: string } | null {
  const text = result.trim();
  if (tool === RUN_MACRO) {
    const m = /^Started macro "([\s\S]*?)"\. [\s\S]*\nMacro run id: (\S+)$/.exec(text);
    return m ? { what: "run", id: m[2], name: m[1] } : null;
  }
  if (tool === PROPOSE_MACRO) {
    const m = /^Proposed macro "([\s\S]*?)"\. [\s\S]*\nMacro proposal id: (\S+)$/.exec(text);
    return m ? { what: "proposal", id: m[2], name: m[1] } : null;
  }
  return null;
}

/** Everything step `index` will run, when the user is being asked to approve it. */
export function approvalDetail(run: Pick<MacroRun, "status" | "steps" | "spec" | "asking_step">, index: number): string {
  const step = run.steps[index];
  if (run.status !== "waiting" || !step || finished(step)) return "";
  if (run.asking_step && index !== runProgress(run).at) return "";
  if (step.full) return step.full;
  const spec = run.spec?.steps?.[index];
  return spec ? [stepFull(spec), ...stepNotes(spec)].join("\n") : step.detail;
}

/** A declined run that had already done some work. */
export const declinedPartway = (run: Pick<MacroRun, "status" | "steps">) => run.status === "declined" && run.steps.some(finished);

/** The approval a waiting run asked for. */
export function macroApproval<T extends { member_id: string; action: string }>(run: Pick<MacroRun, "status" | "name">, approvals: readonly T[]): T | undefined {
  if (run.status !== "waiting") return undefined;
  const head = `Run macro "${run.name}"`;
  return approvals.find((row) => !row.member_id && (row.action === head || row.action.startsWith(`${head}\n`)));
}
