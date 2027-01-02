import assert from "node:assert/strict";
import test from "node:test";
import * as p from "../src/client/index.ts";
import { SettingsStore, unsure, type SettingsSupport } from "../src/client/settings.ts";
import { memoryDisk, UsageCache } from "../src/client/usage.ts";
import { demoClient } from "../src/demo/backend.ts";
import { DEMO_MODELS } from "../src/demo/models.ts";
import { demoAccounts } from "../src/demo/usage.ts";
import { DEFAULT_PREFS, parseAppPrefs, PrefStore } from "../src/lib/prefs.ts";
import { addTools, applyPatch, CAPTAIN_TEMPLATES, routinesFull, chooseRoleModel, commandLines, commandsProblem, CreateAttempt, followupChoices, loosenedCommands, loosens, mergePatch, newCaptain, pageSummary, routineDraft, routineDirty, routineProblem, routineSave, routineState, settingsPatch, toolChoices } from "../src/lib/settings.ts";
import { entriesFor, follow } from "../src/lib/stack.ts";
import { addDays, blankTrigger, monthGrid, nextRun, offsetFor, offsetLabel, readTrigger, triggerLabel, triggerProblem, writeTrigger, zoneGap } from "../src/lib/triggers.ts";
import { RpcError } from "../src/protocol/connection.ts";
import * as read from "../src/protocol/settings.ts";
import type { CaptainConfig, Memory, Routine } from "../src/protocol/types.ts";
import { FakeGateway, memoryStore, random, until } from "./fake-gateway.ts";

const config = (more: object = {}): CaptainConfig => read.captainConfig({ captain: { id: "a", name: "Ada", color_id: "blue", seed: 5, project: "Atlas" }, job: "Lead", ...more })!;
const routine = (more: object = {}): Routine => read.routine({ id: "r", title: "Check", prompt: "Look", trigger: "daily 09:00", utc_offset_minutes: 60, enabled: true, quiet: true, ...more });

test("settings normalize with defaults", () => {
  const c = config({ skills: ["x", "x", 3], connectors: null, rules: { shell: "ask", edits: "maybe", allow_commands: ["ls"] }, max_followups: 0, max_members: "3", role_models: { scout: { model: "m", effort: "low" }, builder: { model: "", effort: "" }, boss: { model: "m" } }, locked: ["job", "other"], extra: 1 });
  assert.deepEqual(c.skills, ["x"]);
  assert.equal(c.connectors, null);
  assert.equal(c.rules.shell, "ask");
  assert.equal(c.rules.edits, "");
  assert.deepEqual(c.rules.ask_commands, []);
  assert.equal(c.max_followups, 0);
  assert.equal(c.max_members, null);
  assert.deepEqual(c.role_models, { scout: { model: "m", effort: "low" } });
  assert.deepEqual(c.locked, ["job"]);
  assert.equal(read.captainConfig({}), null);
  assert.equal(read.captainConfig({ captain: { id: "b" } }, "a"), null);
});

test("lists drop broken and repeated entries", () => {
  assert.deepEqual(read.memories([{ id: "1", text: "t", updated_at: 4, locked: true }, { id: "1", text: "again" }, { text: "no id" }]), [{ id: "1", text: "t", updated_at: 4, locked: true }]);
  const r = routine({ next_run: 0, last_run: 9, last_status: "", locked: ["prompt", "x"], utc_offset_minutes: 5000 });
  assert.equal("next_run" in r, false);
  assert.equal(r.last_run, 9);
  assert.equal("last_status" in r, false);
  assert.deepEqual(r.locked, ["prompt"]);
  assert.equal(r.utc_offset_minutes, 840);
  const [m] = read.macros([{ id: "m", name: "Ship", ask_first: true, steps: [{ title: "Go", type: "ai" }, { title: "?", type: "new" }], last_run: { status: "done", at: 3 } }]);
  assert.deepEqual(m.steps.map((s) => s.type), ["ai", "shell"]);
  assert.deepEqual(m.last_run, { status: "done", at: 3 });
  assert.equal(read.listIn({}, "memories", read.memories), null);
  assert.deepEqual(read.captainSetup({ projects: [{ id: "p", name: "Atlas" }, { name: "x" }] }), { projects: [{ id: "p", name: "Atlas" }], groups: [], default_model: "" });
  assert.equal(read.createdCaptain({ captain: { id: "n" }, warning: "No model" })?.warning, "No model");
  assert.equal(read.createdCaptain({}), null);
});

test("a patch holds only changed fields", () => {
  const c = config({ skills: ["a", "b"], rules: { shell: "ask" }, role_models: { scout: { model: "m", effort: "low" } } });
  assert.deepEqual(settingsPatch(c, { name: " Ada ", color_id: "blue", seed: 5, job: "Lead\n", skills: ["b", "a"], connectors: null, muted: false, max_followups: null, max_members: 2, rules: { shell: "ask", allow_commands: [] }, role_models: { scout: { model: "m", effort: "low" }, tester: null } }), {});
  assert.deepEqual(settingsPatch(c, { name: "Bo", skills: null, max_followups: 0, rules: { shell: "ask", mcp: "deny" }, role_models: { scout: { model: "", effort: "" }, wake: { model: "", effort: "low" } } }), { name: "Bo", skills: null, max_followups: 0, rules: { mcp: "deny" }, role_models: { scout: null, wake: { model: "", effort: "low" } } });
  const locked = config({ locked: ["name", "job", "rules.allow_commands"] });
  assert.deepEqual(settingsPatch(locked, { name: "Bo", job: "x", rules: { allow_commands: ["ls"], ask_commands: ["rm"] } }), { rules: { ask_commands: ["rm"] } });
});

test("patches apply and merge per key", () => {
  const c = config({ rules: { shell: "ask" }, role_models: { scout: { model: "m", effort: "" } } });
  const p = mergePatch({ rules: { mcp: "deny" }, role_models: { scout: null }, muted: true }, { rules: { edits: "allow" }, color_id: "rose", muted: false });
  const out = applyPatch(c, p);
  assert.equal(out.muted, false);
  assert.deepEqual([out.rules.shell, out.rules.mcp, out.rules.edits], ["ask", "deny", "allow"]);
  assert.deepEqual(out.role_models, {});
  assert.equal(out.captain.color, "#e8548a");
  assert.equal(c.rules.mcp, "");
});

test("loosening approvals is noticed", () => {
  assert.ok(loosens("", "allow") && loosens("ask", "") && loosens("deny", "ask") && loosens("deny", "allow"));
  assert.ok(!loosens("", "ask") && !loosens("allow", "") && !loosens("ask", "deny") && !loosens("allow", "allow"));
  assert.deepEqual(commandLines(" ls \n\nls\ngit status"), ["ls", "git status"]);
  assert.deepEqual(commandLines("git\tlog\r\nls"), ["git log", "ls"]);
  assert.ok(commandsProblem(Array(51).fill("x")) && commandsProblem(["x".repeat(201)]));
  const rules = { ...read.emptyRules(), allow_commands: ["ls"], ask_commands: ["push", "rm"] };
  assert.deepEqual(loosenedCommands(rules, { allow_commands: ["ls", "cat"], ask_commands: ["rm"] }), { allowed: ["cat"], unasked: ["push"] });
});

test("every trigger kind round-trips", () => {
  for (const t of ["every 30m", "every 2h", "every 168h", "daily 09:00", "weekdays 23:59", "weekly mon 09:00", "weekly sun 00:00", "once 2027-01-31 09:00", "ci_failed", "new_issue", "new_pr", "new_commit", "once ci_failed", "once new_commit"]) assert.equal(writeTrigger(readTrigger(t)!), t);
  assert.equal(writeTrigger(readTrigger("every 120m")!), "every 2h");
  assert.equal(writeTrigger(readTrigger("weekly friday at 9:05")!), "weekly fri 09:05");
  for (const t of ["", "daily 25:00", "once 2027-02-30 09:00", "monthly 1", "every 3d"]) assert.equal(readTrigger(t), null);
  assert.equal(triggerLabel("monthly 1"), "monthly 1");
  assert.equal(triggerLabel("every 1h"), "Every hour");
  assert.equal(triggerLabel("weekly tue 08:00"), "Tuesdays at 08:00");
  assert.equal(triggerLabel("once new_pr"), "Once, on a new pull request");
  for (const t of CAPTAIN_TEMPLATES) if (t.routine) assert.ok(readTrigger(t.routine.trigger));
});

test("schedules are checked and computed", () => {
  const f = blankTrigger();
  assert.ok(triggerProblem({ ...f, kind: "every", count: 4, unit: "m" }));
  assert.ok(triggerProblem({ ...f, kind: "every", count: 169, unit: "h" }));
  assert.equal(triggerProblem({ ...f, kind: "every", count: 5, unit: "m" }), "");
  assert.ok(triggerProblem({ ...f, kind: "once", date: "2020-01-01" }));
  // Friday 2027-01-01 12:00 UTC.
  const now = Date.UTC(2027, 0, 1, 12);
  assert.equal(nextRun("daily 09:00", 0, now), Date.UTC(2027, 0, 2, 9));
  assert.equal(nextRun("weekdays 09:00", 60, now), Date.UTC(2027, 0, 4, 8));
  assert.equal(nextRun("weekly fri 09:00", -300, now), Date.UTC(2027, 0, 1, 14));
  assert.equal(nextRun("once 2027-01-31 09:00", 120, now), Date.UTC(2027, 0, 31, 7));
  assert.equal(nextRun("ci_failed", 0, now), 0);
  assert.equal(addDays("2027-02-28", 1), "2027-03-01");
  const grid = monthGrid(2027, 2);
  assert.equal(grid[0][0], "2027-02-01");
  assert.equal(grid.flat().filter(Boolean).length, 28);
});

test("a routine on another clock is pointed out", () => {
  const now = Date.UTC(2027, 0, 1, 12);
  const here = offsetFor("daily 09:00", now);
  assert.equal(zoneGap("daily 09:00", here, now), null);
  assert.equal(zoneGap("every 2h", here + 60, now), null);
  assert.equal(zoneGap("daily 09:00", here - 120, now)?.local, "11:00");
  assert.equal(zoneGap("weekly mon 01:00", here + 120, now)?.local, "Sunday at 23:00");
  assert.equal(offsetLabel(0), "UTC");
  assert.equal(offsetLabel(330), "UTC+5:30");
});

test("editing a routine sends only changes", () => {
  const r = routine();
  const d = routineDraft(r);
  assert.equal(routineDirty(d, r), false);
  assert.deepEqual(routineSave({ ...d, title: "New", quiet: false }, r), { routine_id: "r", title: "New", quiet: false });
  assert.deepEqual(routineSave({ ...d, kept: "", form: { ...d.form, time: "10:00" } }, r), { routine_id: "r", trigger: "daily 10:00" });
  assert.deepEqual(routineSave({ ...d, kept: "" }, r), { routine_id: "r" });
  assert.deepEqual(routineSave({ ...d, rezone: true }, r), { routine_id: "r", trigger: "daily 09:00" });
  const locked = routine({ locked: ["prompt"] });
  assert.deepEqual(routineSave({ ...routineDraft(locked), prompt: "x" }, locked), { routine_id: "r" });
  assert.ok(routineProblem({ ...routineDraft(locked), title: "" }, locked));
  const odd = routine({ trigger: "monthly 1" });
  assert.deepEqual(routineSave({ ...routineDraft(odd), quiet: false }, odd), { routine_id: "r", quiet: false });
  const done = routine({ trigger: "once 2020-01-01 09:00", enabled: false, last_run: 5 });
  const again = routineDraft(done);
  assert.equal(routineProblem({ ...again, title: "x" }, done), "");
  assert.deepEqual(routineSave({ ...again, kept: "", form: { ...again.form, date: "2099-01-01" } }, done), { routine_id: "r", trigger: "once 2099-01-01 09:00", enabled: true });
  assert.equal(routineState(done), "Done");
  assert.ok(routinesFull(Array(20).fill(r)));
  assert.ok(!routinesFull([...Array(14).fill(r), ...Array(6).fill(done)]), "old finished follow-ups make room");
  assert.deepEqual(routineSave({ ...routineDraft(), prompt: " Go " }), { prompt: "Go", trigger: "daily 09:00", quiet: true, enabled: true });
});

test("choices and summaries", () => {
  assert.deepEqual(followupChoices(3), [null, 0, 1, 2, 3, 4, 6, 8, 12]);
  assert.deepEqual(chooseRoleModel(DEMO_MODELS, { model: "", effort: "max" }, "claude-haiku-4-5"), { model: "claude-haiku-4-5", effort: "high" });
  assert.equal(chooseRoleModel(DEMO_MODELS, { model: "grok-4.7", effort: "low" }, ""), null);
  assert.deepEqual(toolChoices(["git", "docs"], ["old"], "O"), { all: ["git", "docs", "old"], shown: ["docs", "old"] });
  assert.equal(addTools(["a"], Array.from({ length: 120 }, (_, i) => `t${i}`)).length, 100);
  assert.equal(pageSummary("team", config()), "2 members at once · Same model");
  assert.equal(pageSummary("approvals", config({ rules: { shell: "ask", ask_commands: ["x"] } })), "1 ask · 1 exception");
});

test("retries of one attempt share a client id", () => {
  let n = 0;
  const a = new CreateAttempt(() => `id${++n}`);
  const body = newCaptain({ name: " Ada ", projectId: "p", color: "blue", seed: 1, job: " ", model: "", routine: null });
  assert.deepEqual(body, { name: "Ada", project_id: "p", color_id: "blue", seed: 1 });
  assert.equal(a.idFor("h", body), "id1");
  a.failed(false);
  assert.equal(a.idFor("h", body), "id1");
  assert.equal(a.idFor("h", { ...body, name: "Bo" }), "id2");
  a.failed(unsure(new RpcError("unavailable", "lost", true)));
  assert.equal(a.idFor("h", body), "id2");
  assert.equal(a.idFor("other", body), "id3");
});

function store(answer: (method: string, params: any) => unknown) {
  const calls: { method: string; params: any }[] = [];
  let support: SettingsSupport = "unknown";
  const s = new SettingsStore({
    call: async (_h, method, params) => {
      calls.push({ method, params });
      return answer(method, params);
    },
    hostOf: (_id, h) => h,
    support: () => support,
    learn: (_h, v) => (support = v),
    adopt: () => {},
    random,
    offset: () => 60,
  });
  return { s, calls, support: () => support };
}

test("changes show at once, queue up, and roll back", async () => {
  let held = config();
  let refuse = false;
  const { s, calls } = store((method, p) => {
    if (method === "captain.update_settings") {
      if (refuse) throw new RpcError("invalid", "No.");
      held = applyPatch(held, p.patch);
    }
    return held;
  });
  await s.load("h", "a");
  const one = s.update("h", "a", { muted: true });
  const two = s.update("h", "a", { max_members: 4 });
  const three = s.update("h", "a", { rules: { shell: "ask" } });
  assert.equal(s.view("a").config?.max_members, 4);
  assert.equal(s.view("a").saving, true);
  await Promise.all([one, two, three]);
  assert.deepEqual(calls.slice(1).map((c) => c.params), [{ captain_id: "a", patch: { muted: true }, utc_offset_minutes: 60 }, { captain_id: "a", patch: { max_members: 4, rules: { shell: "ask" } }, utc_offset_minutes: 60 }]);
  refuse = true;
  const bad = s.update("h", "a", { muted: false });
  assert.equal(s.view("a").config?.muted, false);
  await assert.rejects(bad, { code: "invalid" });
  assert.equal(s.view("a").config?.muted, true);
  const text = s.update("h", "a", { job: "Other" }, false);
  assert.equal(s.view("a").config?.job, "Lead");
  await assert.rejects(text);
  s.clear();
  assert.equal(s.view("a").config, null);
});

test("a refused read means the host is too old", async () => {
  const { s, calls, support } = store(() => {
    throw new RpcError("forbidden", "Unknown method.");
  });
  await s.load("h", "a");
  assert.equal(s.view("a").old, true);
  assert.equal(support(), "unsupported");
  await assert.rejects(s.setup("h"), { code: "forbidden" });
  assert.equal(calls.length, 1);
});

test("an unclear addition is looked up before it is sent again", async () => {
  let memories: Memory[] = [];
  let routines: Routine[] = [];
  let mode: "ok" | "lost" | "cut" | "dropped" = "ok";
  let away = false;
  let n = 0;
  const lost = () => new RpcError("unavailable", "Connection lost.", true);
  const { s, calls } = store((method, q) => {
    if (away) throw lost();
    if (method === "captain.settings") return config({ memories, routines });
    if (mode === "dropped") {
      away = true;
      throw lost();
    }
    let out: object;
    if (method === "captain.memory_save") {
      memories = q.memory_id ? memories.map((m) => (m.id === q.memory_id ? { ...m, text: q.text } : m)) : [...memories, { id: `m${++n}`, text: q.text, updated_at: 1 }];
      out = { memories };
    } else {
      const { captain_id: _, routine_id, ...rest } = q;
      routines = routine_id ? routines.map((r) => (r.id === routine_id ? { ...r, ...rest } : r)) : [...routines, routine({ id: `r${++n}`, ...rest })];
      out = { routines };
    }
    if (mode === "lost") throw lost();
    if (mode === "cut") {
      away = true;
      throw lost();
    }
    return out;
  });
  const sent = () => calls.filter((c) => c.method !== "captain.settings").map((c) => c.params);
  await s.load("h", "a");

  // The reply was lost but the host kept it.
  mode = "lost";
  await s.saveRoutine("h", "a", { prompt: "Look", trigger: "every 60m", quiet: true });
  assert.equal(sent().length, 1);
  assert.equal(s.view("a").config?.routines.length, 1);

  // Still away: a retry reads first and sends nothing.
  mode = "cut";
  await assert.rejects(s.saveRoutine("h", "a", { prompt: "Again", trigger: "daily 09:00" }));
  await assert.rejects(s.saveRoutine("h", "a", { prompt: "Again", trigger: "daily 09:00" }));
  assert.equal(sent().length, 2);
  // Back, with an edited draft: the one that landed is amended.
  [away, mode] = [false, "ok"];
  await s.saveRoutine("h", "a", { prompt: "Again, edited", trigger: "daily 09:00" });
  assert.deepEqual(sent()[2], { captain_id: "a", routine_id: "r2", prompt: "Again, edited", utc_offset_minutes: 60 });
  assert.equal(routines.length, 2);

  mode = "cut";
  await assert.rejects(s.saveMemory("h", "a", "Note"));
  [away, mode] = [false, "ok"];
  await s.saveMemory("h", "a", "Note");
  assert.equal(sent().length, 4, "the memory that landed isn't sent twice");

  // It never arrived, so the retry sends it.
  mode = "dropped";
  await assert.rejects(s.saveMemory("h", "a", "Other"));
  [away, mode] = [false, "ok"];
  await s.saveMemory("h", "a", "Other");
  assert.deepEqual(memories.map((m) => m.text), ["Note", "Other"]);
});

test("the model is read and changed without an open chat", async () => {
  let now = { model: "grok-4.7", effort: "high", context_window: null, provider: "xai" };
  let refuse = false;
  const { s, calls, support } = store((method, q) => {
    if (refuse) throw new RpcError("forbidden", "No.");
    if (method === "captain.set_model") return (now = { ...now, model: q.model });
    return { groups: DEMO_MODELS, current: now };
  });
  await Promise.all([s.loadModel("h", "a"), s.loadModel("h", "a")]);
  await s.loadModel("h", "a");
  assert.equal(calls.length, 1);
  assert.equal(s.view("a").model?.model, "grok-4.7");
  assert.equal(s.view("a").groups?.length, DEMO_MODELS.length);
  await s.setModel("h", "a", { model: "grok-4.6" });
  assert.deepEqual(calls[1].params, { captain_id: "a", model: "grok-4.6" });
  assert.equal(s.view("a").model?.model, "grok-4.6");
  refuse = true;
  await s.loadModel("h", "a", true);
  assert.deepEqual([s.view("a").model, s.view("a").noModel, support()], [null, true, "unknown"]);
});

test("a relayed host that refused settings gets another chance", async (t) => {
  const d = await new FakeGateway("d").listen();
  d.features = ["captains", "settings"];
  d.others = [{ ...new FakeGateway("s", "server").host, relay: true }];
  let old = true;
  d.handler = (c) => {
    if (c.method === "captains.list") return { captains: c.host ? [{ id: "a" }] : [] };
    if (c.method === "captain.settings") {
      if (old) throw new RpcError("forbidden", "No.");
      return config();
    }
    return {};
  };
  const { creds, session } = await p.pair(d.link(), { random, name: "Phone", platform: "ios" });
  const m = new p.Manager({ creds, store: memoryStore(), random, timing: { backoffMin: 20, backoffMax: 60, ping: 60000, watch: 20, settingsRetry: 400 }, initial: session });
  t.after(async () => {
    m.stop();
    await d.stop();
  });
  m.start();
  const support = () => m.getState().hosts.find((h) => h.host.id === "s")?.settings;
  await until(() => m.getState().captains.length === 1);
  const refuse = async () => {
    await m.settings.load("s", "a");
    assert.equal(support(), "unsupported");
  };
  await refuse();
  m.resume();
  assert.equal(support(), "unknown");
  await refuse();
  await m.refresh();
  assert.equal(support(), "unknown");
  await refuse();
  await until(() => support() === "unknown");
  old = false;
  await m.settings.load("s", "a");
  assert.equal(support(), "supported");
  assert.equal(m.settings.view("a").old, false);
});

test("the demo creates captains and keeps their settings", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  c.start();
  await until(() => c.getState().hosts.filter((h) => h.phase === "online" || h.phase === "relayed").length === 3 && c.getState().captains.some((r) => r.captain.id === "nova"));
  const support = (id: string) => c.getState().hosts.find((h) => h.host.id === id)?.settings;
  assert.equal(support("desk"), "supported");
  assert.equal(support("edge"), "unknown");
  await c.settings.load("edge", "nova");
  assert.equal(support("edge"), "supported");

  const setup = await c.settings.setup("desk");
  const ask = { client_id: "once", name: "Iris", project_id: setup.projects[0].id, color_id: "tide", seed: 9, routine: CAPTAIN_TEMPLATES[3].routine! };
  const { captain } = await c.settings.create("desk", ask);
  assert.equal((await c.settings.create("desk", ask)).captain.id, captain.id);
  assert.equal(c.getState().captains.filter((r) => r.captain.id === captain.id).length, 1);

  const stack = entriesFor({ k: "captain", target: { hostId: "desk", captain }, config: { page: "routines", routine: "new" } });
  assert.deepEqual(stack.map((e) => e.name), ["List", "Captain", "Config", "Config", "Config"]);
  follow(c, stack[4]);
  await until(() => c.getState().chat?.phase === "live");
  await c.settings.load("desk", captain.id);
  assert.equal(c.settings.view(captain.id).config?.routines.length, 1);
  await c.settings.update("desk", captain.id, { name: "Iris II", color_id: "dusk" });
  assert.equal(c.getState().chat?.chat?.captain.name, "Iris II");
  assert.equal(c.getState().captains.find((r) => r.captain.id === captain.id)?.captain.color_id, "dusk");
  await c.settings.saveMemory("desk", captain.id, "Remember this");
  await c.settings.forget("desk", captain.id, c.settings.view(captain.id).config!.memories[0].id);
  assert.equal(c.settings.view(captain.id).config?.memories.length, 0);

  await c.settings.setModel("desk", captain.id, { model: "grok-4.6" });
  assert.equal(c.getState().chat?.chat?.model?.model, "grok-4.6");
  await assert.rejects(c.settings.create("desk", { ...ask, client_id: "two", model: "nope" }), { code: "not_found" });
  await assert.rejects(c.settings.update("desk", captain.id, { role_models: { scout: { model: "nope", effort: "" } } }), { code: "not_found" });

  follow(c, { name: "Config", params: { target: c.getState().captains.find((r) => r.captain.id === "lyra")!, peek: true } });
  assert.equal(c.getState().chat, null, "settings from the list open no chat");
  await c.settings.loadModel("desk", "lyra");
  assert.equal(c.settings.view("lyra").model?.model, "grok-4.7");
  assert.equal(c.getState().captains.find((r) => r.captain.id === "lyra")?.captain.unread, true);
});

test("prefs persist and cached usage can be cleared", async () => {
  assert.deepEqual(parseAppPrefs("nonsense"), DEFAULT_PREFS);
  let disk = JSON.stringify({ stillAvatars: true, model: "m", modelName: "M" });
  const p = new PrefStore(DEFAULT_PREFS, async () => disk, parseAppPrefs, (t) => (disk = t));
  p.set({ haptics: false });
  await p.ready;
  assert.deepEqual(parseAppPrefs(disk), { ...DEFAULT_PREFS, haptics: false, stillAvatars: true, model: "m", modelName: "M" });

  const files = memoryDisk();
  const make = () => new UsageCache({ identity: "i", deviceId: "d", disk: files, fetch: { accounts: async () => demoAccounts(Date.now()), history: () => Promise.reject(new Error("x")) }, reachable: () => true });
  const u = make();
  u.learn("supported");
  await u.ensure(["accounts"]);
  u.forget();
  assert.equal(u.getState().accounts.data, null);
  assert.equal(make().getState().accounts.data, null);
  assert.equal(make().support, "supported");
  await u.ensure(["accounts"]);
  assert.ok(u.getState().accounts.data);
});
