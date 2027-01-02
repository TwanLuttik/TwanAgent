
/** Mirrors the control API in `captain_runtime.rs`. Empty rule values follow the chat. */
export type RuleValue = "" | "allow" | "ask" | "deny";
export type RuleKey = "shell" | "edits" | "commit" | "mcp" | "routines" | "handoff";

export type CaptainRules = Record<RuleKey, RuleValue> & {
  allow_commands: string[];
  ask_commands: string[];
};

/** Empty fields inherit. */
export type RoleModel = { model: string; effort: string; context_window: number | null };
export type RoleModelKey = "scout" | "builder" | "tester" | "reviewer" | "small" | "wake";
export type RoleModels = Partial<Record<RoleModelKey, RoleModel>>;
export const ROLE_MODEL_KEYS: readonly RoleModelKey[] = ["scout", "builder", "tester", "reviewer", "small", "wake"];

export type CaptainSettings = {
  job: string;
  model: string;
  skills: string[] | null;
  connectors: string[] | null;
  rules: CaptainRules;
  max_followups: number | null;
  muted: boolean;
  offset: number | null;
  /** Left out while nothing is set. */
  role_models?: RoleModels;
  max_members?: number | null;
  /** Members summarize their context early. */
  member_fold?: boolean;
  /** Small work keeps its usual effort instead of running one step lower. */
  keep_small_effort?: boolean;
};

export type ChildPhase = "active" | "paused" | "done" | "closed";

/** Set on a captain another captain started for one job. */
export type ChildLink = {
  parent_captain_id: string;
  phase: ChildPhase;
  /** What it reported to its parent. Empty until done. */
  summary: string;
};

const CHILD_PHASES: readonly string[] = ["active", "paused", "done", "closed"];

export function readChildLink(value: unknown): ChildLink | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<Record<keyof ChildLink, unknown>>;
  const parent = typeof row.parent_captain_id === "string" ? row.parent_captain_id.trim() : "";
  if (!parent) return undefined;
  const summary = typeof row.summary === "string" ? row.summary.trim() : "";
  const phase = typeof row.phase === "string" && CHILD_PHASES.includes(row.phase) ? (row.phase as ChildPhase) : summary ? "done" : "paused";
  return { parent_captain_id: parent, phase, summary };
}

export type StoredCaptain = {
  id: string;
  name: string;
  home: string;
  avatar: string;
  color: string;
  seed: number;
  settings: CaptainSettings;
  remote: boolean;
  created_at: number;
  busy: boolean;
  needs_you: boolean;
  activity: number;
  seen: number;
  /** Newer abilities of the machine running this captain. Older servers send none. */
  features?: string[];
  /** Model of its latest turn. Kept outside `settings`, which only holds what the user edits. */
  last_model?: string;
  /** Effort and permission of its latest turn, kept the same way. */
  last_effort?: string;
  last_permission?: string;
  child?: ChildLink;
  /** Set once a paired phone created or edited this captain. */
  phone?: { rev: number; look: number; made: boolean };
};

/** A captain as the control API sends it. */
export function readCaptain(row: StoredCaptain): StoredCaptain {
  const raw = row.settings as { last_model?: string; last_effort?: string; last_permission?: string } | undefined;
  const last = raw?.last_model ?? row.last_model ?? "";
  const effort = raw?.last_effort ?? row.last_effort ?? "";
  const permission = raw?.last_permission ?? row.last_permission ?? "";
  const { child: link, ...rest } = row;
  const child = readChildLink(link);
  return {
    ...rest,
    settings: readSettings(row.settings),
    last_model: last,
    ...(effort ? { last_effort: effort } : {}),
    ...(permission ? { last_permission: permission } : {}),
    ...(child ? { child } : {}),
  };
}

export type CaptainMemory = { id: string; text: string; updated_at: number };

export type CaptainRoutine = {
  id: string;
  captain_id: string;
  title: string;
  prompt: string;
  trigger: string;
  offset: number;
  enabled: boolean;
  quiet: boolean;
  next_run: number;
  last_run: number;
  last_status: string;
  /** Shell command run before each scheduled run. */
  precheck?: string;
  /** Id of a macro run instead of that command. */
  precheck_macro?: string;
  /** Runs read the whole chat instead of this routine's recent outcomes. */
  full_context?: boolean;
};

/** The precheck fields to save. Empty values clear what was stored. */
export function precheckFields(row: Partial<CaptainRoutine>, once: boolean): Pick<CaptainRoutine, "precheck" | "precheck_macro" | "full_context"> {
  const macro = once ? "" : (row.precheck_macro ?? "").trim();
  return {
    precheck: once || macro ? "" : (row.precheck ?? "").trim(),
    precheck_macro: macro,
    full_context: !once && Boolean(row.full_context),
  };
}

export type CaptainApproval = {
  id: string;
  captain_id: string;
  member_id: string;
  who: string;
  action: string;
  created_at: number;
};

export type LiveCaptainMember = {
  id: string;
  captain_id: string;
  name: string;
  role: string;
  status: string;
  started_at: number;
};

export type CaptainNews = {
  id: number;
  captain_id: string;
  name: string;
  home: string;
  kind: "update" | "needs_you" | "error" | string;
  text: string;
  at: number;
  notify: boolean;
};

export type CaptainRecord = StoredCaptain;
export type CaptainMemberLive = LiveCaptainMember;
export type CaptainActivity = CaptainNews;
export type CaptainSettingsPatch = Partial<CaptainSettings>;

export type CaptainOverview = {
  loaded?: boolean;
  captains: StoredCaptain[];
  approvals: CaptainApproval[];
  members: LiveCaptainMember[];
};

export type CaptainDetail = {
  captain: StoredCaptain;
  memories: CaptainMemory[];
  routines: CaptainRoutine[];
};

/** Whether the machine running this captain supports a newer ability. */
export function captainCan(row: StoredCaptain | undefined, feature: "member_message" | "follow_up" | "retry" | "child_captains" | "macros" | "team_summary" | "team_settings" | "savings" | "routine_precheck"): boolean {
  return Boolean(row?.features?.includes(feature));
}

export const EMPTY_OVERVIEW: CaptainOverview = { loaded: false, captains: [], approvals: [], members: [] };

export type CaptainSetup = {
  settings?: CaptainSettingsPatch;
  /** Model for this captain's messages and background work. */
  model?: string;
  routine?: NewRoutine | null;
};

export type NewRoutine = { title: string; prompt: string; trigger: string; quiet: boolean };

export const DEFAULT_FOLLOWUPS = 4;
/** Mirror `MAX_RUNNING_TEAMMATES` and `MOST_MEMBERS`. */
export const DEFAULT_MEMBERS = 2;
export const MOST_MEMBERS = 6;

export function readRoleModels(value: unknown): RoleModels {
  const out: RoleModels = {};
  if (!value || typeof value !== "object") return out;
  for (const key of ROLE_MODEL_KEYS) {
    const row = (value as Record<string, Partial<RoleModel> | undefined>)[key];
    const model = typeof row?.model === "string" ? row.model.trim() : "";
    const effort = typeof row?.effort === "string" ? row.effort.trim() : "";
    if (!model && !effort) continue;
    const window = model && typeof row?.context_window === "number" && row.context_window > 0 ? row.context_window : null;
    out[key] = { model, effort, context_window: window };
  }
  return out;
}

/** `models` with one entry replaced. An entry that inherits everything is dropped. */
export function withRoleModel(models: RoleModels | undefined, key: RoleModelKey, next: RoleModel | null): RoleModels {
  return readRoleModels({ ...models, [key]: next ?? undefined });
}

const EFFORT_LADDER = ["low", "medium", "high", "xhigh", "max"];

/**
 * What the savings preset changes. It only fills in what the user left unset:
 * scouts and testers one effort step lower, small tasks on low, and early folding.
 * `efforts` are the levels the captain's model offers, in any order.
 */
export function savingsPreset(settings: CaptainSettings, model: string, effort: string, efforts: readonly string[]): Partial<CaptainSettings> {
  const patch: Partial<CaptainSettings> = {};
  if (!settings.member_fold) patch.member_fold = true;
  // MiniMax requests carry no effort.
  if (/^minimax/i.test(model)) return patch;
  const levels = EFFORT_LADDER.filter((level) => efforts.includes(level));
  const at = levels.indexOf(effort);
  const lower = at > 0 ? levels[at - 1] : "";
  const low = at > 0 && levels[0] === "low" ? "low" : "";
  const roles: RoleModels = { ...settings.role_models };
  const fill = (key: RoleModelKey, level: string) => {
    if (level && !roles[key]) roles[key] = { model: "", effort: level, context_window: null };
  };
  fill("scout", lower);
  fill("tester", lower);
  if (!settings.keep_small_effort) fill("small", low);
  if (Object.keys(roles).length !== Object.keys(settings.role_models ?? {}).length) patch.role_models = roles;
  return patch;
}

/** Minutes east of UTC. */
export function localOffset(at = new Date()): number {
  return -at.getTimezoneOffset() || 0;
}

export function emptySettings(): CaptainSettings {
  return {
    job: "",
    model: "",
    skills: null,
    connectors: null,
    rules: { shell: "", edits: "", commit: "", mcp: "", routines: "", handoff: "", allow_commands: [], ask_commands: [] },
    max_followups: null,
    muted: false,
    offset: null,
  };
}

export function readSettings(value: Partial<CaptainSettings> | null | undefined): CaptainSettings {
  const base = emptySettings();
  const given = value ?? {};
  const roles = readRoleModels(given.role_models);
  return {
    job: given.job ?? base.job,
    model: given.model ?? base.model,
    skills: given.skills ?? null,
    connectors: given.connectors ?? null,
    rules: { ...base.rules, ...(given.rules ?? {}) },
    max_followups: given.max_followups ?? null,
    muted: Boolean(given.muted),
    offset: given.offset ?? null,
    ...(Object.keys(roles).length ? { role_models: roles } : {}),
    ...(typeof given.max_members === "number" ? { max_members: given.max_members } : {}),
    ...(given.member_fold === true ? { member_fold: true } : {}),
    ...(given.keep_small_effort === true ? { keep_small_effort: true } : {}),
  };
}

/** Only what the user changed, so a job the captain saved meanwhile is kept. */
export function settingsPatch(before: CaptainSettings, after: CaptainSettings): Partial<CaptainSettings> {
  const patch: Record<string, unknown> = {};
  // Team settings are left out until set, so an unset one equals its cleared value.
  const unset: Partial<CaptainSettings> = { role_models: {}, max_members: null, member_fold: false, keep_small_effort: false };
  for (const key of Object.keys(after) as (keyof CaptainSettings)[]) {
    if (JSON.stringify(before[key] ?? unset[key]) !== JSON.stringify(after[key] ?? unset[key])) patch[key] = after[key];
  }
  return patch as Partial<CaptainSettings>;
}

export function commandLines(text: string): string[] {
  return [...new Set(text.split("\n").map((line) => line.trim()).filter(Boolean))];
}

export type CaptainBadge = "needs you" | "working" | "unread" | "";

export function captainWorking(view: CaptainOverview, id: string): boolean {
  return view.captains.some((row) => row.id === id && row.busy) || view.members.some((row) => row.captain_id === id);
}

export function captainBadge(view: CaptainOverview, id: string, running = false): CaptainBadge {
  const row = view.captains.find((captain) => captain.id === id);
  if (row?.needs_you || view.approvals.some((item) => item.captain_id === id)) return "needs you";
  if (running || captainWorking(view, id)) return "working";
  if (row && row.activity > row.seen) return "unread";
  return "";
}

/** The most urgent state in a folded list. */
export function loudestBadge(badges: readonly CaptainBadge[]): CaptainBadge {
  for (const badge of ["needs you", "unread", "working"] as const) {
    if (badges.includes(badge)) return badge;
  }
  return "";
}

function shape(view: CaptainOverview, id: string): string {
  const row = view.captains.find((captain) => captain.id === id);
  return JSON.stringify([
    row?.busy ?? false,
    row?.needs_you ?? false,
    row?.activity ?? 0,
    row?.child?.phase ?? "",
    view.approvals.filter((item) => item.captain_id === id).map((item) => item.id),
    view.members.filter((item) => item.captain_id === id).map((item) => item.id),
  ]);
}

/** Captains whose transcript may have moved since the last look. */
export function movedCaptains(before: CaptainOverview, after: CaptainOverview): StoredCaptain[] {
  return after.captains.filter((row) => shape(before, row.id) !== shape(after, row.id));
}

export type TriggerKind = "once" | "every" | "daily" | "weekdays" | "weekly" | "ci_failed" | "new_issue" | "new_pr" | "new_commit";

export const TRIGGER_KINDS: { value: TriggerKind; label: string }[] = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Every week" },
  { value: "every", label: "On an interval" },
  { value: "ci_failed", label: "When CI fails" },
  { value: "new_pr", label: "On a new pull request" },
  { value: "new_issue", label: "On a new issue" },
  { value: "new_commit", label: "On a new commit" },
];

export const WEEKDAYS = [
  { value: "mon", label: "Monday" },
  { value: "tue", label: "Tuesday" },
  { value: "wed", label: "Wednesday" },
  { value: "thu", label: "Thursday" },
  { value: "fri", label: "Friday" },
  { value: "sat", label: "Saturday" },
  { value: "sun", label: "Sunday" },
];

export const ONCE_KIND: { value: TriggerKind; label: string } = { value: "once", label: "Once" };

/** `date` and `single` belong to one-time follow-ups. */
export type TriggerForm = { kind: TriggerKind; time: string; day: string; count: number; unit: "m" | "h"; date?: string; single?: boolean };

/** A follow-up that runs one time. */
export function isOnceTrigger(trigger: string): boolean {
  return trigger.trim().startsWith("once ");
}

export function isEventTrigger(trigger: string): boolean {
  return ["ci_failed", "new_issue", "new_pr", "new_commit"].includes(trigger.replace(/^once /, ""));
}

/** Tomorrow as `YYYY-MM-DD`. */
export function tomorrowDate(now = new Date()): string {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${next.getFullYear()}-${two(next.getMonth() + 1)}-${two(next.getDate())}`;
}

export function readTrigger(trigger: string): TriggerForm {
  const form: TriggerForm = { kind: "daily", time: "09:00", day: "mon", count: 1, unit: "h" };
  const [head = "", a = "", b = ""] = trigger.trim().split(/\s+/);
  if (head === "once") {
    if (isEventTrigger(a)) return { ...form, kind: a as TriggerKind, single: true };
    return { ...form, kind: "once", date: a, time: b || form.time };
  }
  if (isEventTrigger(head)) return { ...form, kind: head as TriggerKind };
  if (head === "daily" || head === "weekdays") return { ...form, kind: head, time: a || form.time };
  if (head === "weekly") return { ...form, kind: "weekly", day: a || form.day, time: b || form.time };
  const every = /^(\d+)([mh])$/.exec(a);
  if (head === "every" && every) {
    return { ...form, kind: "every", count: Number(every[1]), unit: every[2] as "m" | "h" };
  }
  return form;
}

export function writeTrigger(form: TriggerForm): string {
  if (form.kind === "once") return `once ${form.date || tomorrowDate()} ${form.time}`;
  if (isEventTrigger(form.kind)) return form.single ? `once ${form.kind}` : form.kind;
  if (form.kind === "every") return `every ${Math.max(1, Math.floor(form.count) || 1)}${form.unit}`;
  if (form.kind === "weekly") return `weekly ${form.day} ${form.time}`;
  return `${form.kind} ${form.time}`;
}

export function triggerLabel(trigger: string): string {
  const form = readTrigger(trigger);
  const event = isEventTrigger(form.kind) ? TRIGGER_KINDS.find((row) => row.value === form.kind) : null;
  if (event) return form.single ? `Once, ${event.label[0].toLowerCase()}${event.label.slice(1)}` : event.label;
  if (form.kind === "once") {
    const at = new Date(`${form.date}T${form.time}`);
    if (Number.isNaN(at.getTime())) return "Once";
    return `Once, ${at.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
  }
  if (form.kind === "every") {
    const unit = form.unit === "h" ? "hour" : "minute";
    return form.count === 1 ? `Every ${unit}` : `Every ${form.count} ${unit}s`;
  }
  if (form.kind === "weekly") {
    return `${WEEKDAYS.find((row) => row.value === form.day)?.label ?? form.day}s at ${form.time}`;
  }
  return `${form.kind === "weekdays" ? "Weekdays" : "Daily"} at ${form.time}`;
}

export type CaptainTemplate = {
  id: string;
  label: string;
  name: string;
  job: string;
  routine: NewRoutine | null;
};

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
