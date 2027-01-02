// Captain setup and settings for the demo backend, with the host's checks.
import { IDLE } from "../client/chat-state.ts";
import { utcOffset } from "../client/usage.ts";
import { CAPTAIN_AVATAR_COLORS } from "../lib/avatar.ts";
import { effortFor, findModel } from "../lib/models.ts";
import { applyPatch, CAPTAIN_TEMPLATES, hexOf, LIMITS, MOST_MEMBERS, routinesFull } from "../lib/settings.ts";
import { addDays, everyMinutes, isOnceTrigger, localDate, MAX_EVERY, MIN_EVERY, nextRun, offsetFor, readTrigger, writeTrigger } from "../lib/triggers.ts";
import { RpcError } from "../protocol/connection.ts";
import { emptyRules, ROLE_KEYS, RULE_KEYS, RULE_VALUES } from "../protocol/settings.ts";
import type { CaptainConfig, CaptainSetup, CaptainTools, CreatedCaptain, Memory, Method, Methods, ModelSettings, Project, RoleKey, RoleModel, Routine, RoutineSave, SettingsPatch } from "../protocol/types.ts";
import { demoId, type DemoCaptain } from "./fixtures.ts";
import { DEMO_MODEL, DEMO_MODELS, demoChange } from "./models.ts";

export type DemoSettings = "normal" | "old" | "loading" | "empty" | "noprojects" | "offline" | "failing";
type Stored = Omit<CaptainConfig, "captain">;

const HOUR = 3600000;
const PROJECTS: Record<string, string[]> = { desk: ["Atlas", "Infrastructure", "Mobile app", "Website"], srv: ["Billing", "Data pipeline"], edge: ["Infrastructure"], lab: [] };
const TOOLS: CaptainTools = {
  skills: ["brainstorming", "code-review", "design", "docs", "frontend", "pdf", "release", "sql", "systematic-debugging", "test-driven-development", "threejs", "writing-plans"],
  connectors: ["github", "linear", "notion", "sentry"],
};
const METHODS = new Set<string>(["captain.setup", "captain.create", "captain.settings", "captain.tools", "captain.update_settings", "captain.memory_save", "captain.memory_delete", "captain.routine_save", "captain.routine_delete", "captain.routine_run"]);
export const isSettingsMethod = (m: string) => METHODS.has(m);

const fail = (code: string, message: string): never => {
  throw new RpcError(code, message);
};
// Checks and wording follow src-tauri/service/src/mobile/settings.rs.
const length = (s: string) => [...s].length;
const odd = () => fail("invalid", "Unexpected or missing parameters.");
const locked = () => fail("forbidden", "This can't be edited on your phone. Edit it on your desktop.");
const gone = (what: string) => fail("not_found", `That ${what} no longer exists.`);
const control = (s: string) => /[\u0000-\u001f\u007f-\u009f]/.test(s);
const only = (o: unknown, keys: string[]) => {
  if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).some((k) => !keys.includes(k))) odd();
};
function check(s: unknown, min: number, max: number, what: string): string {
  const t = typeof s === "string" ? s.trim() : odd();
  if (length(t) < min) fail("invalid", `${what} can't be empty.`);
  if (length(t) > max) fail("invalid", `${what} can be at most ${max} characters.`);
  return t;
}
function checkName(s: unknown) {
  const t = check(s, 1, LIMITS.name, "The name");
  return control(t) ? fail("invalid", "The name must be one line.") : t;
}
function checkLook(color?: string, seed?: number) {
  if (color !== undefined && !CAPTAIN_AVATAR_COLORS.some((c) => c.id === color)) fail("invalid", "Unknown color.");
  if (seed !== undefined && !(Number.isInteger(seed) && seed >= 0 && seed <= 2147483647)) fail("invalid", "Invalid avatar seed.");
}
function checkOffset(o?: number) {
  if (o !== undefined && !(Number.isInteger(o) && o >= -840 && o <= 840)) fail("invalid", "utc_offset_minutes must be between -840 and 840.");
}
function checkRange(n: number | null | undefined, min: number, max: number, message: string) {
  if (n !== undefined && n !== null && !(Number.isInteger(n) && n >= min && n <= max)) fail("invalid", message);
}
function checkCommands(list: string[]): string[] {
  if (!Array.isArray(list)) odd();
  if (list.length > LIMITS.commands) fail("invalid", `A command list holds at most ${LIMITS.commands} commands.`);
  const out = list.map((x) => check(x, 0, LIMITS.command, "A command"));
  if (out.some(control)) fail("invalid", "Each command must be one line.");
  return [...new Set(out.filter(Boolean))];
}
function checkTrigger(raw: unknown) {
  const form = (typeof raw === "string" && raw.length <= 80 && readTrigger(raw)) || fail("invalid", 'That schedule isn\'t valid. Try "every 2h" or "daily 09:00".');
  if (form.kind === "every" && (everyMinutes(form) < MIN_EVERY || everyMinutes(form) > MAX_EVERY)) fail("invalid", "An interval must be between 5 minutes and 7 days.");
  return form;
}
const has = (m: { efforts: { id: string }[] } | undefined, e: string) => !!e && !!m?.efforts.some((x) => x.id === e);

/** One role's model as the host fills it in. */
function role(r: RoleModel, was: RoleModel | undefined, base: ModelSettings): RoleModel | null {
  only(r, ["model", "effort"]);
  const model = (r.model ?? "").trim();
  const effort = (r.effort ?? "").trim();
  if (!model && !effort) return null;
  const same = !!was && was.model === model;
  if (same && was.effort === effort) return was;
  const any = DEMO_MODELS.some((g) => g.models.some((m) => has(m, effort)));
  const bad = () => fail("invalid", "That thinking level isn't offered.");
  if (!model) {
    const own = findModel(DEMO_MODELS, base.model);
    return (own ? has(own.model, effort) : any) ? { model, effort } : bad();
  }
  const hit = findModel(DEMO_MODELS, model);
  if (!hit) {
    if (!same) return fail("not_found", "That model is no longer available.");
    return effort && !any ? bad() : { model, effort };
  }
  if (!hit.group.available && !same) fail("unavailable", `${hit.group.label} isn't connected. Set it up on your desktop.`);
  return { model, effort: effortFor(hit.model, effort || base.effort) };
}

const blank = (): Stored => ({ job: "", skills: null, connectors: null, rules: emptyRules(), max_followups: null, muted: false, max_members: null, role_models: {}, memories: [], routines: [], macros: [] });

function routine(id: string, title: string, prompt: string, trigger: string, now: number, more: Partial<Routine> = {}): Routine {
  const offset = more.utc_offset_minutes ?? offsetFor(trigger, now);
  const r: Routine = { id, title, prompt, trigger, utc_offset_minutes: offset, enabled: true, quiet: true, ...more };
  const next = r.enabled ? nextRun(trigger, offset, now) : 0;
  return next ? { ...r, next_run: next } : r;
}
const memory = (id: string, text: string, at: number, locked = false): Memory => ({ id, text, updated_at: at, ...(locked ? { locked: true as const } : {}) });

function fixture(id: string, now: number): Stored {
  const base = blank();
  if (id === "juno") {
    const today = localDate(new Date(now));
    const far = utcOffset(now) >= 0 ? utcOffset(now) - 300 : utcOffset(now) + 300;
    return {
      ...base,
      job: CAPTAIN_TEMPLATES[0].job,
      skills: ["code-review", "design", "frontend", "systematic-debugging", "test-driven-development"],
      rules: { ...emptyRules(), shell: "ask", edits: "allow", commit: "ask", handoff: "deny", allow_commands: ["npm test", "npm run lint"], ask_commands: ["git push", "npm run migrate"] },
      max_members: 3,
      role_models: { scout: { model: "claude-haiku-4-5", effort: "low" }, reviewer: { model: "claude-opus-5-5", effort: "high" }, small: { model: "", effort: "low" } },
      memories: [
        memory("mem1", "The staging database resets every Sunday at 02:00.", now - 200 * HOUR),
        memory("mem2", "Prefers small pull requests with a before and after measurement.", now - 120 * HOUR),
        memory("mem3", "Shipping quotes come from two carriers. The second one rate limits above 20 requests a second.", now - 50 * HOUR),
        memory("mem4", "Never touch the legacy tax tables without asking first.", now - 26 * HOUR),
        memory("mem5", "The checkout load test lives in perf/checkout and needs the VPN.", now - 5 * HOUR),
        memory("mem6", "Payment bundle budget is 180 KB gzipped.", now - HOUR),
      ],
      routines: [
        routine("r1", "Morning checkout report", "Summarize yesterday's checkout latency and call out anything slower than the 400 ms budget.", "weekdays 09:00", now, { last_run: now - 20 * HOUR, last_status: "Nothing to report" }),
        routine("r2", "Triage failed CI", CAPTAIN_TEMPLATES[1].routine!.prompt, "ci_failed", now, { last_run: now - 3 * HOUR, last_status: "Reported" }),
        routine("r3", "Check the quote cache hit rate", "Look at the quote cache hit rate after a day of traffic and tell me if it dropped below 80%.", `once ${addDays(today, 2)} 14:30`, now, { quiet: false }),
        routine("r4", "Weekly dependency review", "List outdated dependencies and flag security updates.", "weekly fri 16:00", now, { utc_offset_minutes: far }),
        routine("r5", "Watch error rates", "Check the checkout error rate.", "every 30m", now, { enabled: false }),
      ],
      macros: [
        { id: "mac1", name: "Deploy to staging", description: "Builds the storefront and ships it to staging.", ask_first: true, steps: [{ title: "Run unit tests", type: "shell" }, { title: "Build storefront", type: "script" }, { title: "Bump the release tag", type: "edit" }, { title: "Commit release", type: "commit" }, { title: "Deploy", type: "shell" }], last_run: { status: "done", at: now - 6 * HOUR } },
        { id: "mac2", name: "Warm the quote cache", description: "Prefills quotes for the busiest routes.", ask_first: false, steps: [{ title: "Fetch top routes", type: "script" }, { title: "Fill cache", type: "shell" }, { title: "Summarize", type: "ai" }], last_run: { status: "failed", at: now - 30 * HOUR } },
      ],
    };
  }
  if (id === "orion")
    return {
      ...base,
      job: "Keep billing accurate. Reconcile invoices nightly using the key [hidden] and report gaps before the books close.",
      locked: ["job", "rules.allow_commands"],
      rules: { ...emptyRules(), commit: "deny", allow_commands: ["curl https://billing.internal/[hidden]"] },
      muted: true,
      max_followups: 2,
      memories: [memory("mem1", "The ledger export is at [hidden]/exports.", now - 8 * HOUR, true), memory("mem2", "Books close on the third working day.", now - 2 * HOUR)],
      routines: [routine("r1", "Nightly reconciliation", "Compare the ledger at [hidden] with open invoices.", "daily 02:00", now, { locked: ["prompt"] })],
    };
  if (id === "lyra") return { ...base, job: "You look after the developer docs. Keep examples working and the tone friendly.", memories: [memory("mem1", "Docs build with `npm run docs`.", now - 4 * HOUR)] };
  if (id === "nova") return { ...base, job: CAPTAIN_TEMPLATES[1].job, routines: [routine("r1", "Triage failed CI", CAPTAIN_TEMPLATES[1].routine!.prompt, "ci_failed", now)] };
  return base;
}

export type DemoWorld = {
  add(c: DemoCaptain): void;
  get(id: string): DemoCaptain;
  changed(c: DemoCaptain): void;
  model(id: string): ModelSettings;
  setModel(id: string, model: string): void;
  work(c: DemoCaptain, reply: string, done: () => void): void;
};

export class DemoConfig {
  mode: DemoSettings = "normal";
  private held = new Map<string, Stored>();
  private made = new Map<string, string>();
  private w: DemoWorld;
  constructor(w: DemoWorld) {
    this.w = w;
  }

  private projects(host: string): Project[] {
    return this.mode === "noprojects" ? [] : (PROJECTS[host] ?? []).map((name, i) => ({ id: `prj_${host}${i}`, name }));
  }

  private of(id: string): Stored {
    let s = this.held.get(id);
    if (!s) this.held.set(id, (s = fixture(id, Date.now())));
    return s;
  }

  handle(host: string, method: Method, p: any): unknown {
    if (this.mode === "old") fail("forbidden", "This method is not available on mobile.");
    if (method === "captain.setup") return { projects: this.projects(host), groups: DEMO_MODELS, default_model: DEMO_MODEL.model } satisfies CaptainSetup;
    if (method === "captain.create") return this.create(host, p);
    checkOffset(p.utc_offset_minutes);
    let c: DemoCaptain;
    try {
      c = this.w.get(p.captain_id);
    } catch {
      return fail("not_found", "Captain not found.");
    }
    const s = this.of(c.captain.id);
    const now = Date.now();
    const write = method !== "captain.settings" && method !== "captain.tools";
    if (write && this.mode === "failing") fail("unavailable", "That change couldn't be saved. Try again.");
    const find = (id: string) => s.routines.find((r) => r.id === id) ?? gone("routine");
    switch (method) {
      case "captain.settings":
        return { captain: c.captain, ...s };
      case "captain.tools":
        return TOOLS;
      case "captain.update_settings": {
        const patch = this.checked(c.captain.id, s, p.patch);
        const { captain, ...rest } = applyPatch({ captain: c.captain, ...s }, patch);
        this.held.set(c.captain.id, rest);
        if (captain !== c.captain) {
          c.captain = captain;
          this.w.changed(c);
        }
        return { captain: c.captain, ...rest };
      }
      case "captain.memory_save": {
        const text = check(p.text, 1, LIMITS.memory, "The memory");
        if (p.memory_id) {
          const m = s.memories.find((x) => x.id === p.memory_id) ?? gone("memory");
          if (m.locked) locked();
          s.memories = s.memories.map((x) => (x === m ? { ...m, text, updated_at: now } : x));
        } else if (!s.memories.some((x) => x.text.toLowerCase() === text.toLowerCase())) {
          if (s.memories.length >= LIMITS.memories) fail("conflict", "This captain's memory is full. Forget an older memory first.");
          s.memories = [...s.memories, memory(demoId("mem"), text, now)];
        }
        return { memories: s.memories };
      }
      case "captain.memory_delete":
        if (!s.memories.some((x) => x.id === p.memory_id)) gone("memory");
        s.memories = s.memories.filter((x) => x.id !== p.memory_id);
        return { memories: s.memories };
      case "captain.routine_save": {
        const old = p.routine_id ? find(p.routine_id) : undefined;
        const r = this.save(s, p, old);
        s.routines = old ? s.routines.map((x) => (x === old ? r : x)) : [...s.routines, r];
        return { routines: s.routines };
      }
      case "captain.routine_delete":
        find(p.routine_id);
        s.routines = s.routines.filter((x) => x.id !== p.routine_id);
        return { routines: s.routines };
      case "captain.routine_run": {
        const r = find(p.routine_id);
        const { next_run, ...rest } = r;
        const once = isOnceTrigger(r.trigger);
        s.routines = s.routines.map((x) => (x === r ? { ...rest, ...(next_run && !once ? { next_run } : {}), last_run: now, last_status: "Running", enabled: once ? false : r.enabled } : x));
        this.w.work(c, `Finished "${r.title}". Nothing needs your attention right now.`, () => {
          const held = this.of(c.captain.id);
          held.routines = held.routines.map((x) => (x.id === r.id && x.last_status === "Running" ? { ...x, last_status: r.quiet ? "Nothing to report" : "Reported" } : x));
        });
        return { routines: s.routines };
      }
    }
    return fail("forbidden", "This method is not available on mobile.");
  }

  private checked(id: string, s: Stored, raw: SettingsPatch): SettingsPatch {
    only(raw, ["name", "color_id", "seed", "job", "skills", "connectors", "rules", "max_followups", "muted", "max_members", "role_models"]);
    const patch = { ...raw };
    if (patch.name !== undefined) patch.name = checkName(patch.name);
    checkLook(patch.color_id, patch.seed);
    if (patch.job !== undefined) patch.job = check(patch.job, 0, LIMITS.job, "The job");
    checkRange(patch.max_followups, 0, LIMITS.followups, "Follow-ups must be between 0 and 12.");
    checkRange(patch.max_members, 1, MOST_MEMBERS, "Members at once must be between 1 and 6.");
    for (const k of ["skills", "connectors"] as const) {
      const list = patch[k];
      if (!list) continue;
      if (list.length > LIMITS.tools) fail("invalid", `Choose at most ${LIMITS.tools} skills or connectors.`);
      if (list.some((t) => !TOOLS[k].includes(t) && !s[k]?.includes(t))) fail("invalid", `One of those ${k} isn't available in this project.`);
      patch[k] = [...new Set(list)];
    }
    if (patch.rules !== undefined) {
      only(patch.rules, [...RULE_KEYS, "allow_commands", "ask_commands"]);
      const rules = (patch.rules = { ...patch.rules });
      for (const k of RULE_KEYS) if (rules[k] !== undefined && !RULE_VALUES.includes(rules[k])) fail("invalid", "An approval rule must be allow, ask, deny, or the default.");
      for (const k of ["allow_commands", "ask_commands"] as const) if (rules[k] !== undefined) rules[k] = checkCommands(rules[k]);
    }
    for (const k of s.locked ?? []) {
      const sent = k === "name" || k === "job" ? patch[k] : patch.rules?.[k === "rules.allow_commands" ? "allow_commands" : "ask_commands"];
      if (sent !== undefined) locked();
    }
    if (patch.role_models !== undefined) {
      const roles: NonNullable<SettingsPatch["role_models"]> = {};
      for (const [k, r] of Object.entries(patch.role_models) as [RoleKey, RoleModel | null][]) {
        if (!ROLE_KEYS.includes(k)) fail("invalid", "Unknown team role.");
        roles[k] = r && role(r, s.role_models[k], this.w.model(id));
      }
      patch.role_models = roles;
    }
    return patch;
  }

  private save(s: Stored, p: RoutineSave & { utc_offset_minutes?: number }, old?: Routine): Routine {
    const now = Date.now();
    if (!old && p.prompt === undefined) fail("invalid", "Say what the routine should do.");
    if (!old && p.trigger === undefined) fail("invalid", "Choose when the routine runs.");
    const given = p.title === undefined ? undefined : check(p.title, 0, LIMITS.title, "The routine title");
    const asked = p.prompt === undefined ? undefined : check(p.prompt, 1, LIMITS.prompt, "The routine prompt");
    const form = checkTrigger(p.trigger ?? old?.trigger);
    for (const k of old?.locked ?? []) if (p[k] !== undefined) locked();
    if (given === "" && old?.locked?.includes("prompt")) fail("invalid", "Give this routine a title.");
    if (!old && routinesFull(s.routines)) fail("conflict", `A captain can have at most ${LIMITS.routines} routines.`);
    const prompt = asked ?? old!.prompt;
    const title = (given ?? old?.title ?? "") || [...prompt.split("\n")[0]].slice(0, 48).join("");
    const trigger = writeTrigger(form);
    const offset = !old || p.trigger !== undefined ? (p.utc_offset_minutes ?? old?.utc_offset_minutes ?? utcOffset(now)) : old.utc_offset_minutes;
    const enabled = p.enabled ?? old?.enabled ?? true;
    const same = !!old && old.trigger === trigger && old.utc_offset_minutes === offset && old.enabled === enabled;
    if (!same && enabled && form.kind === "once" && nextRun(trigger, offset, now) <= now) fail("invalid", "That time has passed.");
    const { next_run, last_status, ...rest } = old ?? ({} as Partial<Routine>);
    return routine(old?.id ?? demoId("r"), title, prompt, trigger, now, { ...rest, utc_offset_minutes: offset, enabled, quiet: p.quiet ?? old?.quiet ?? false, ...(same && last_status ? { last_status } : {}), ...(same && next_run ? { next_run } : {}) });
  }

  private create(host: string, p: Methods["captain.create"][0]): CreatedCaptain {
    only(p, ["client_id", "name", "project_id", "color_id", "seed", "job", "model", "routine", "utc_offset_minutes"]);
    if (!p.client_id || length(p.client_id) > 128) fail("invalid", "Invalid client_id.");
    const name = checkName(p.name);
    checkLook(p.color_id, p.seed);
    checkOffset(p.utc_offset_minutes);
    const s: Stored = { ...blank(), job: check(p.job ?? "", 0, LIMITS.job, "The job") };
    if (p.routine) {
      only(p.routine, ["title", "prompt", "trigger", "quiet"]);
      s.routines = [this.save(s, { ...p.routine, utc_offset_minutes: p.utc_offset_minutes })];
    }
    const key = `${host}:${p.client_id}`;
    const held = this.made.get(key);
    if (held) return { captain: this.w.get(held).captain };
    const project = this.projects(host).find((x) => x.id === p.project_id) ?? fail("not_found", "That project is no longer available.");
    const model = p.model?.trim() || DEMO_MODEL.model;
    demoChange(DEMO_MODEL, { model });
    const color = p.color_id ?? "blue";
    const id = demoId("new");
    const c: DemoCaptain = {
      host,
      captain: { id, name, project: project.name, avatar: "wave", color: hexOf(color), color_id: color, seed: p.seed ?? 1 + Math.floor(Math.random() * 1_000_000), status: "idle", status_text: "", preview: "", updated_at: Date.now(), unread: false, approvals: 0, members_active: 0 },
      messages: [], base: 0, live: IDLE, members: [], plan: null, approvals: [], choice: null, logs: {},
    };
    this.w.add(c);
    this.held.set(id, s);
    this.w.setModel(id, model);
    this.made.set(key, id);
    this.w.changed(c);
    return { captain: c.captain };
  }
}
