// Captain settings as the phone shows and changes them. Labels and templates
// come from the desktop's captain-settings.ts and CaptainSettingsPages.tsx.
import { ROLE_KEYS, RULE_KEYS, roleModel } from "../protocol/settings.ts";
import type { Captain, CaptainConfig, ConfigLock, ModelGroup, NewCaptain, NewRoutine, RoleKey, RoleModel, Routine, RoutineSave, RuleKey, Rules, RuleValue, SettingsPatch } from "../protocol/types.ts";
import { CAPTAIN_AVATAR_COLORS, captainAvatarColor } from "./avatar.ts";
import { count } from "./format.ts";
import { effortFor, effortLabel, findModel } from "./models.ts";
import { tintOf } from "./tint.ts";
import { blankTrigger, isEventTrigger, isOnceTrigger, offsetFor, readTrigger, triggerProblem, writeTrigger, type TriggerForm } from "./triggers.ts";

export const LIMITS = { name: 48, job: 6000, memory: 1000, memories: 80, title: 80, prompt: 4000, routines: 20, commands: 50, command: 200, tools: 100, followups: 12 };
export const DEFAULT_FOLLOWUPS = 4;
export const DEFAULT_MEMBERS = 2;
export const MOST_MEMBERS = 6;

export type CaptainTemplate = { id: string; label: string; name: string; job: string; routine: NewRoutine | null };

export const CAPTAIN_TEMPLATES: CaptainTemplate[] = [
  {
    id: "lead",
    label: "Feature lead",
    name: "Ada",
    job: "You own features from idea to working code. By default, have one builder implement it in a single pass with light checks, and let that builder run a final check if one is needed. Save scouting, a separate tester, and a review after testing for large or risky features. Let me pick which review findings to fix, then send those to a builder.",
    routine: null,
  },
  {
    id: "ci",
    label: "CI medic",
    name: "Linus",
    job: "You keep this project's CI healthy. When a run fails, find the cause, say whether it is flaky or a real break, and propose the smallest fix. Don't change code unless I ask.",
    routine: {
      title: "Triage failed CI",
      prompt: "Look into the failed CI run that triggered this. Report what failed, the likely cause, and the smallest fix.",
      trigger: "ci_failed",
      quiet: true,
    },
  },
  {
    id: "review",
    label: "PR reviewer",
    name: "Grace",
    job: "You give a first review of new pull requests. Focus on bugs, missing tests, and risky changes. Report to me here. Never comment on or change the pull request yourself.",
    routine: {
      title: "Review new pull requests",
      prompt: "Review the new pull request that triggered this. Summarize what it does and list concrete problems worth raising.",
      trigger: "new_pr",
      quiet: false,
    },
  },
  {
    id: "brief",
    label: "Daily briefing",
    name: "Iris",
    job: "You keep me up to date on this project. Summarize what changed and point out anything that needs my attention. Stay read-only.",
    routine: {
      title: "Morning briefing",
      prompt: "Summarize what changed in this repository since the last working day and call out anything that needs my attention.",
      trigger: "weekdays 09:00",
      quiet: true,
    },
  },
];

export type SettingsPage = "profile" | "behavior" | "team" | "tools" | "approvals" | "routines" | "macros" | "memory";
export const PAGES: { id: SettingsPage; label: string; group: string; text: string }[] = [
  { id: "profile", label: "Profile", group: "Captain", text: "Who this captain is and where it works." },
  { id: "behavior", label: "Behavior", group: "Captain", text: "What this captain is responsible for and how it works." },
  { id: "team", label: "Team", group: "Captain", text: "How many members work at once, and which models they use." },
  { id: "tools", label: "Tools", group: "Access", text: "The skills and connectors this captain can use." },
  { id: "approvals", label: "Approvals", group: "Access", text: "For this captain and its team, including background work. Default follows the chat's permissions. Read-only mode still blocks changes and shell." },
  { id: "routines", label: "Routines", group: "Work", text: "Work this captain does on its own." },
  { id: "macros", label: "Macros", group: "Work", text: "Fixed sequences of steps this captain proposed. They run directly, without an agent." },
  { id: "memory", label: "Memory", group: "Work", text: "Lasting notes kept for every future conversation." },
];

export const ROLE_ROWS: { key: RoleKey; title: string; text: string }[] = [
  { key: "scout", title: "Scouts", text: "Look things up and report." },
  { key: "builder", title: "Builders", text: "Change files and run commands." },
  { key: "tester", title: "Testers", text: "Run tests and report failures." },
  { key: "reviewer", title: "Reviewers", text: "Read changes for bugs." },
  { key: "small", title: "Small tasks", text: "Work the captain marks as small and simple, in any role." },
];
export const WAKE_ROW = { key: "wake" as RoleKey, title: "Follow-ups", text: "Turns that start by themselves when a member finishes." };

export const RULE_GROUPS: { title: string; rules: { key: RuleKey; label: string; text: string }[] }[] = [
  {
    title: "Code and commands",
    rules: [
      { key: "shell", label: "Shell commands", text: "Running commands in the terminal." },
      { key: "edits", label: "File edits", text: "Builders changing files." },
      { key: "commit", label: "Commits", text: "Builders committing their work." },
    ],
  },
  {
    title: "Autonomy",
    rules: [
      { key: "mcp", label: "MCP tools", text: "Calling tools from connectors." },
      { key: "routines", label: "Creating routines", text: "Scheduling work on its own." },
      { key: "handoff", label: "Handoffs", text: "Giving work to other captains." },
    ],
  },
];
export const RULE_CHOICES: { id: RuleValue; label: string }[] = [
  { id: "", label: "Default" },
  { id: "allow", label: "Allow" },
  { id: "ask", label: "Ask me" },
  { id: "deny", label: "Block" },
];
export const ruleLabel = (v: RuleValue) => RULE_CHOICES.find((c) => c.id === v)?.label ?? "Default";

// ---------- patches ----------

const sameList = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((x, i) => x === b[i]));
const sameSet = (a: readonly string[] | null, b: readonly string[] | null) => (a === null || b === null ? a === b : a.length === b.length && a.every((x) => b.includes(x)));
const sameRole = (a: RoleModel | null | undefined, b: RoleModel | null | undefined) => (a?.model ?? "") === (b?.model ?? "") && (a?.effort ?? "") === (b?.effort ?? "");

export const isLocked = (c: CaptainConfig, k: ConfigLock) => !!c.locked?.includes(k);
/** The palette id a captain shows, or "" for a color outside the palette. */
export function colorId(c: Pick<Captain, "color" | "color_id">): string {
  const id = tintOf(c).color.id;
  return CAPTAIN_AVATAR_COLORS.some((x) => x.id === id) ? id : "";
}
export const hexOf = (id: string) => `#${captainAvatarColor(id).from.map((n) => n.toString(16).padStart(2, "0")).join("")}`;

/** Only what differs from `c`. Locked fields are never sent. */
export function settingsPatch(c: CaptainConfig, want: SettingsPatch): SettingsPatch {
  const out: SettingsPatch = {};
  if (want.name !== undefined && !isLocked(c, "name") && want.name.trim() !== c.captain.name.trim()) out.name = oneLine(want.name);
  if (want.color_id !== undefined && want.color_id !== colorId(c.captain)) out.color_id = want.color_id;
  if (want.seed !== undefined && want.seed !== c.captain.seed) out.seed = want.seed;
  if (want.job !== undefined && !isLocked(c, "job") && want.job.trim() !== c.job.trim()) out.job = want.job.trim();
  if (want.skills !== undefined && !sameSet(want.skills, c.skills)) out.skills = want.skills;
  if (want.connectors !== undefined && !sameSet(want.connectors, c.connectors)) out.connectors = want.connectors;
  if (want.max_followups !== undefined && want.max_followups !== c.max_followups) out.max_followups = want.max_followups;
  if (want.muted !== undefined && want.muted !== c.muted) out.muted = want.muted;
  if (want.max_members !== undefined && (want.max_members ?? DEFAULT_MEMBERS) !== (c.max_members ?? DEFAULT_MEMBERS)) out.max_members = want.max_members;
  if (want.rules) {
    const r: Partial<Rules> = {};
    for (const k of RULE_KEYS) {
      const v = want.rules[k];
      if (v !== undefined && v !== c.rules[k]) r[k] = v;
    }
    for (const k of ["allow_commands", "ask_commands"] as const) {
      const v = want.rules[k];
      if (v !== undefined && !isLocked(c, `rules.${k}`) && !sameList(v, c.rules[k])) r[k] = v;
    }
    if (Object.keys(r).length) out.rules = r;
  }
  if (want.role_models) {
    const r: NonNullable<SettingsPatch["role_models"]> = {};
    for (const k of ROLE_KEYS) {
      const v = want.role_models[k];
      if (v !== undefined && !sameRole(v, c.role_models[k])) r[k] = roleModel(v);
    }
    if (Object.keys(r).length) out.role_models = r;
  }
  return out;
}

export const isEmptyPatch = (p: SettingsPatch) => Object.keys(p).length === 0;

/** Two patches as one, the later winning. */
export function mergePatch(a: SettingsPatch, b: SettingsPatch): SettingsPatch {
  const out = { ...a, ...b };
  if (a.rules && b.rules) out.rules = { ...a.rules, ...b.rules };
  if (a.role_models && b.role_models) out.role_models = { ...a.role_models, ...b.role_models };
  return out;
}

/** What `c` looks like once the host takes `p`. */
export function applyPatch(c: CaptainConfig, p: SettingsPatch): CaptainConfig {
  const { name, color_id, seed, rules, role_models, ...rest } = p;
  const out: CaptainConfig = { ...c, ...rest };
  if (name !== undefined || color_id !== undefined || seed !== undefined) {
    out.captain = { ...c.captain };
    if (name !== undefined) out.captain.name = name;
    if (color_id !== undefined) Object.assign(out.captain, { color_id, color: hexOf(color_id) });
    if (seed !== undefined) out.captain.seed = seed;
  }
  if (rules) out.rules = { ...c.rules, ...rules };
  if (role_models) {
    out.role_models = { ...c.role_models };
    for (const k of ROLE_KEYS) {
      const v = role_models[k];
      if (v === undefined) continue;
      const r = roleModel(v);
      if (r) out.role_models[k] = r;
      else delete out.role_models[k];
    }
  }
  return out;
}

// ---------- approvals ----------

const STRICT: Record<RuleValue, number> = { allow: 0, "": 1, ask: 2, deny: 3 };

/** Setting Allow, or moving away from Ask or Block to something looser. */
export const loosens = (from: RuleValue, to: RuleValue) => from !== to && STRICT[to] < STRICT[from];

/** Control characters, which the host refuses inside a name or command. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
export const oneLine = (text: string) => text.replace(CONTROL, " ").trim();

export function commandLines(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map(oneLine).filter(Boolean))];
}

export function commandsProblem(list: string[]): string {
  if (list.length > LIMITS.commands) return `Keep each list to ${LIMITS.commands} commands.`;
  if (list.some((l) => [...l].length > LIMITS.command)) return `Keep each command under ${LIMITS.command} characters.`;
  return "";
}

/** What a change to the command lists loosens: added always-allow and dropped always-ask commands. */
export function loosenedCommands(before: Rules, after: Partial<Rules>): { allowed: string[]; unasked: string[] } {
  return {
    allowed: (after.allow_commands ?? before.allow_commands).filter((x) => !before.allow_commands.includes(x)),
    unasked: before.ask_commands.filter((x) => !(after.ask_commands ?? before.ask_commands).includes(x)),
  };
}

// ---------- choices ----------

export const followupLabel = (n: number | null) => (n === null ? "Auto" : n === 0 ? "Off" : String(n));
export const followupChoices = (n: number | null): (number | null)[] => [null, ...[...new Set([0, 1, 2, 4, 6, 8, 12, n ?? 0])].sort((a, b) => a - b)];
export const membersValue = (n: number) => (n === DEFAULT_MEMBERS ? null : n);

export const offers = (groups: ModelGroup[] | undefined, id: string) => !!id && !!findModel(groups, id)?.group.available;
export const modelName = (groups: ModelGroup[] | undefined, id: string) => findModel(groups, id)?.model.name ?? id;

/** A role's new model. The effort carries over when that model has it. */
export function chooseRoleModel(groups: ModelGroup[] | undefined, was: RoleModel | undefined, model: string, baseEffort = ""): RoleModel | null {
  if (!model) return null;
  const hit = findModel(groups, model);
  if (!hit) return { model, effort: "" };
  return { model, effort: hit.model.efforts.length ? effortFor(hit.model, was?.effort || baseEffort) : "" };
}

export function roleSummary(groups: ModelGroup[] | undefined, key: RoleKey, r: RoleModel | undefined): string {
  const inherit = key === "small" ? "Same as role" : "Same as captain";
  const effort = r?.effort ? (findModel(groups, r.model)?.model.efforts.find((e) => e.id === r.effort)?.label ?? effortLabel(r.effort)) : "";
  return [r?.model ? modelName(groups, r.model) : inherit, effort].filter(Boolean).join(" · ");
}

/** Available tools first, then stored ones the host no longer lists. */
export function toolChoices(available: string[] | null, value: string[] | null, query = "") {
  const all = [...new Set([...(available ?? []), ...(value ?? [])])];
  const needle = query.trim().toLowerCase();
  return { all, shown: needle ? all.filter((n) => n.toLowerCase().includes(needle)) : all };
}

/** Adds what fits under the host's limit. */
export const addTools = (value: string[], more: string[]) => [...new Set([...value, ...more])].slice(0, Math.max(LIMITS.tools, value.length));

// ---------- routines ----------

export type RoutineDraft = { title: string; prompt: string; quiet: boolean; form: TriggerForm; /** The stored schedule, kept while the form doesn't change it. */ kept: string; /** Moves the stored schedule to this phone's clock. */ rezone: boolean };

export function routineDraft(r?: Routine, now = new Date()): RoutineDraft {
  return { title: r?.title ?? "", prompt: r?.prompt ?? "", quiet: r?.quiet ?? true, form: (r && readTrigger(r.trigger, now)) || blankTrigger(now), kept: r?.trigger ?? "", rezone: false };
}

export const draftTrigger = (d: RoutineDraft) => (d.kept && !d.rezone ? d.kept : writeTrigger(d.form));

export const routineFinished = (r: Routine) => isOnceTrigger(r.trigger) && !r.enabled && !!r.last_run;
/** A run is waiting or under way, and the host won't say when it ends. */
export const routineBusy = (r: Routine) => r.last_status === "Queued" || r.last_status === "Running";
/** The host clears all but the latest five finished follow-ups before refusing another. */
export function routinesFull(list: Routine[]): boolean {
  const done = list.filter((r) => routineFinished(r) && r.last_status !== "Queued").length;
  return list.length - Math.max(0, done - 5) >= LIMITS.routines;
}

/** Whether the schedule in the draft will be sent. */
function reschedules(d: RoutineDraft, r: Routine): boolean {
  if (d.rezone) return true;
  if (d.kept) return false;
  const old = readTrigger(r.trigger);
  return !old || writeTrigger(old) !== writeTrigger(d.form);
}

/** What to send for a draft: everything for a new routine, only changes otherwise. */
export function routineSave(d: RoutineDraft, r?: Routine): RoutineSave {
  const title = d.title.trim();
  const prompt = d.prompt.trim();
  if (!r) return { ...(title ? { title } : {}), prompt, trigger: writeTrigger(d.form), quiet: d.quiet, enabled: true };
  const out: RoutineSave = { routine_id: r.id };
  if (!r.locked?.includes("title") && title !== r.title.trim()) out.title = title;
  if (!r.locked?.includes("prompt") && prompt !== r.prompt.trim()) out.prompt = prompt;
  if (d.quiet !== r.quiet) out.quiet = d.quiet;
  if (reschedules(d, r)) {
    out.trigger = writeTrigger(d.form);
    // Giving a finished follow-up a new time schedules it again.
    if (routineFinished(r)) out.enabled = true;
  }
  return out;
}

export const routineDirty = (d: RoutineDraft, r?: Routine) => (r ? Object.keys(routineSave(d, r)).length > 1 : !!(d.title.trim() || d.prompt.trim()));

export function routineProblem(d: RoutineDraft, r?: Routine, now = Date.now()): string {
  if (!d.prompt.trim()) return "Say what the routine should do.";
  const save = routineSave(d, r);
  if (save.title === "" && r?.locked?.includes("prompt")) return "Give this routine a title.";
  if (save.trigger === undefined) return "";
  const problem = triggerProblem(d.form, now);
  // A paused routine may keep a time in the past.
  if (problem && r && !r.enabled && !save.enabled && d.form.kind === "once" && problem.includes("passed")) return "";
  return problem;
}

export const routineOffset = (save: RoutineSave, now = Date.now()) => offsetFor(save.trigger ?? "", now);

export function routineState(r: Routine, now = Date.now()): string {
  const event = isEventTrigger(r.trigger);
  const once = isOnceTrigger(r.trigger);
  if (routineFinished(r)) return r.last_status || "Done";
  if (!r.enabled) return "Paused";
  if (once && !event) return "Scheduled";
  const next = !event && r.next_run ? `Next: ${whenLabel(r.next_run, now)}` : "";
  return [r.last_status, next].filter(Boolean).join(" · ") || "Waiting";
}

export function whenLabel(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === new Date(now).toDateString()) return `today ${time}`;
  const far = at - now > 6 * 86400000;
  return `${d.toLocaleDateString(undefined, far ? { month: "short", day: "numeric" } : { weekday: "short" })} ${time}`;
}

// ---------- overview ----------

const tools = (v: string[] | null, one: string, many: string) => (v === null ? `All ${many}` : `${v.length} ${v.length === 1 ? one : many}`);

export function pageSummary(page: SettingsPage, c: CaptainConfig, model = ""): string {
  switch (page) {
    case "profile":
      return [c.captain.project || "No project", model].filter(Boolean).join(" · ");
    case "behavior":
      return [c.job.trim() ? "Job set" : "No job", c.max_followups === 0 ? "No follow-ups" : c.max_followups === null ? "Auto follow-ups" : count(c.max_followups, "follow-up"), c.muted ? "Muted" : ""].filter(Boolean).join(" · ");
    case "team": {
      const n = Object.keys(c.role_models).length;
      return `${count(c.max_members ?? DEFAULT_MEMBERS, "member")} at once · ${n ? `${n} custom ${n === 1 ? "model" : "models"}` : "Same model"}`;
    }
    case "tools":
      return c.skills === null && c.connectors === null ? "All skills and connectors" : `${tools(c.skills, "skill", "skills")} · ${tools(c.connectors, "connector", "connectors")}`;
    case "approvals": {
      const parts = (["allow", "ask", "deny"] as const).map((v) => {
        const n = RULE_KEYS.filter((k) => c.rules[k] === v).length;
        return n ? `${n} ${v === "allow" ? "allowed" : v === "ask" ? "ask" : "blocked"}` : "";
      }).filter(Boolean);
      const extra = c.rules.allow_commands.length + c.rules.ask_commands.length;
      if (extra) parts.push(count(extra, "exception"));
      return parts.join(" · ") || "Follows the chat's permissions";
    }
    case "routines": {
      const on = c.routines.filter((r) => r.enabled).length;
      if (!c.routines.length) return "None yet";
      return on === c.routines.length ? `${on} active` : `${on} of ${c.routines.length} active`;
    }
    case "macros":
      return c.macros.length ? count(c.macros.length, "macro") : "None yet";
    case "memory":
      return c.memories.length ? `${c.memories.length} saved` : "None yet";
  }
}

// ---------- creating ----------

export type CaptainForm = { name: string; projectId: string; color: string; seed: number; job: string; model: string; routine: NewRoutine | null };

export function newCaptain(f: CaptainForm): Omit<NewCaptain, "client_id"> {
  const job = f.job.trim();
  return {
    name: oneLine(f.name),
    project_id: f.projectId,
    color_id: f.color,
    seed: f.seed,
    ...(job ? { job } : {}),
    ...(f.model ? { model: f.model } : {}),
    ...(f.routine ? { routine: f.routine } : {}),
  };
}

/**
 * One client_id per attempt to create a captain. Retries reuse it. After a
 * failure that may have gone through, even an edited form keeps it, so a lost
 * reply can't leave two captains behind.
 */
export class CreateAttempt {
  private id = "";
  private host = "";
  private body = "";
  private unsure = false;
  private make: () => string;
  constructor(make: () => string) {
    this.make = make;
  }
  idFor(host: string, body: object): string {
    const key = JSON.stringify(body);
    if (!this.id || host !== this.host || (key !== this.body && !this.unsure)) {
      this.id = this.make();
      this.unsure = false;
    }
    this.host = host;
    this.body = key;
    return this.id;
  }
  /** `unsure` when the host may have created it anyway. */
  failed(unsure: boolean) {
    if (unsure) this.unsure = true;
  }
}
