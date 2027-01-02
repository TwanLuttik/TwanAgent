// Tolerant readers for captain setup and settings. Text is kept as sent, so
// saving one field never rewrites another.
import { arr, captain, modelList, num, obj, str, strings } from "./normalize.ts";
import type { CaptainConfig, CaptainSetup, CaptainTools, ConfigLock, CreatedCaptain, Macro, MacroStepType, Memory, Project, RoleKey, RoleModel, RoleModels, Routine, RoutineLock, RuleKey, Rules, RuleValue } from "./types.ts";

export const RULE_KEYS: readonly RuleKey[] = ["shell", "edits", "commit", "mcp", "routines", "handoff"];
export const RULE_VALUES: readonly RuleValue[] = ["", "allow", "ask", "deny"];
export const ROLE_KEYS: readonly RoleKey[] = ["scout", "builder", "tester", "reviewer", "small", "wake"];
const CONFIG_LOCKS: readonly ConfigLock[] = ["name", "job", "rules.allow_commands", "rules.ask_commands"];
const ROUTINE_LOCKS: readonly RoutineLock[] = ["title", "prompt"];
const STEP_TYPES: readonly MacroStepType[] = ["shell", "script", "edit", "commit", "ai"];

const isObj = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const whole = (v: unknown) => (finite(v) ? Math.trunc(v) : null);
const unique = (v: unknown) => [...new Set(strings(v))];
const locks = <T extends string>(v: unknown, all: readonly T[]) => all.filter((k) => strings(v).includes(k));

function distinct<T extends { id: string }>(list: T[]): T[] {
  const seen = new Set<string>();
  return list.filter((x) => !!x.id && !seen.has(x.id) && !!seen.add(x.id));
}

export function emptyRules(): Rules {
  return { shell: "", edits: "", commit: "", mcp: "", routines: "", handoff: "", allow_commands: [], ask_commands: [] };
}

export function rules(v: unknown): Rules {
  const o = obj(v);
  const out = emptyRules();
  for (const k of RULE_KEYS) out[k] = RULE_VALUES.includes(o[k] as RuleValue) ? (o[k] as RuleValue) : "";
  out.allow_commands = strings(o.allow_commands);
  out.ask_commands = strings(o.ask_commands);
  return out;
}

export function roleModel(v: unknown): RoleModel | null {
  const o = obj(v);
  const model = text(o.model).trim();
  const effort = text(o.effort).trim();
  return model || effort ? { model, effort } : null;
}

export function roleModels(v: unknown): RoleModels {
  const o = obj(v);
  const out: RoleModels = {};
  for (const k of ROLE_KEYS) {
    const r = roleModel(o[k]);
    if (r) out[k] = r;
  }
  return out;
}

export function memories(v: unknown): Memory[] {
  return distinct(arr(v).map((x) => {
    const o = obj(x);
    const m: Memory = { id: str(o.id), text: text(o.text), updated_at: num(o.updated_at) };
    if (o.locked === true) m.locked = true;
    return m;
  }));
}

export function routine(v: unknown): Routine {
  const o = obj(v);
  const r: Routine = {
    id: str(o.id),
    title: text(o.title),
    prompt: text(o.prompt),
    trigger: text(o.trigger).trim(),
    utc_offset_minutes: Math.max(-840, Math.min(840, whole(o.utc_offset_minutes) ?? 0)),
    enabled: o.enabled === true,
    quiet: o.quiet === true,
  };
  if (num(o.next_run) > 0) r.next_run = num(o.next_run);
  if (num(o.last_run) > 0) r.last_run = num(o.last_run);
  if (text(o.last_status)) r.last_status = text(o.last_status);
  const l = locks(o.locked, ROUTINE_LOCKS);
  if (l.length) r.locked = l;
  return r;
}
export const routines = (v: unknown) => distinct(arr(v).map(routine));

export function macros(v: unknown): Macro[] {
  return distinct(arr(v).map((x) => {
    const o = obj(x);
    const m: Macro = {
      id: str(o.id),
      name: text(o.name),
      description: text(o.description),
      ask_first: o.ask_first === true,
      steps: arr(o.steps).slice(0, 100).map((s) => {
        const r = obj(s);
        return { title: text(r.title), type: STEP_TYPES.includes(r.type as MacroStepType) ? (r.type as MacroStepType) : "shell" };
      }),
    };
    const last = obj(o.last_run);
    if (text(last.status)) m.last_run = { status: text(last.status), at: num(last.at) };
    return m;
  }));
}

/** Null when the reply isn't a captain's settings. */
export function captainConfig(v: unknown, id = ""): CaptainConfig | null {
  if (!isObj(v)) return null;
  const o = obj(v);
  if (!isObj(o.captain)) return null;
  const c = captain(o.captain);
  if (!c.id) c.id = id;
  if (!c.id || (id && c.id !== id)) return null;
  const out: CaptainConfig = {
    captain: c,
    job: text(o.job),
    skills: Array.isArray(o.skills) ? unique(o.skills) : null,
    connectors: Array.isArray(o.connectors) ? unique(o.connectors) : null,
    rules: rules(o.rules),
    max_followups: whole(o.max_followups),
    muted: o.muted === true,
    max_members: whole(o.max_members),
    role_models: roleModels(o.role_models),
    memories: memories(o.memories),
    routines: routines(o.routines),
    macros: macros(o.macros),
  };
  const l = locks(o.locked, CONFIG_LOCKS);
  if (l.length) out.locked = l;
  return out;
}

export function captainSetup(v: unknown): CaptainSetup {
  const o = obj(v);
  const projects: Project[] = distinct(arr(o.projects).map((p) => ({ id: text(obj(p).id), name: text(obj(p).name) || "Project" })));
  return { projects, groups: modelList(o).groups, default_model: text(o.default_model) };
}

export function captainTools(v: unknown): CaptainTools {
  const o = obj(v);
  return { skills: unique(o.skills), connectors: unique(o.connectors) };
}

export function createdCaptain(v: unknown): CreatedCaptain | null {
  const o = obj(v);
  const c = captain(o.captain);
  if (!c.id) return null;
  return text(o.warning).trim() ? { captain: c, warning: text(o.warning).trim() } : { captain: c };
}

/** A write's reply must carry its list, or an empty one would wipe the screen. */
export function listIn<T>(v: unknown, key: "memories" | "routines", read: (v: unknown) => T): T | null {
  const l = obj(v)[key];
  return Array.isArray(l) ? read(l) : null;
}
