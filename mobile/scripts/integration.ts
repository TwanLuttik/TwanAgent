// End-to-end check of the mobile client against the Rust demo gateway.
//   npm run integration                 builds the gateway, then runs
//   npm run integration -- <binary>     uses an existing debug twanagent-server
// The desktop side is the scripted demo. The relayed server is the real
// captain backend over a throwaway store.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect as tcp, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import * as p from "../src/client/index.ts";
import { readCard } from "../src/lib/cards.ts";
import { docIndex, memberDocs, type DocIndex } from "../src/lib/docs.ts";
import { latestRuns, layout, reportLead } from "../src/lib/feed.ts";
import { accountViews, headline } from "../src/lib/forecast.ts";
import { docsIn, markedPlain, parseDocument, parseMarkdown, rawSpans, unmark, type Block } from "../src/lib/markdown.ts";
import { findModel, preview } from "../src/lib/models.ts";
import { chunk, findAnchor } from "../src/lib/reading.ts";
import { applyPatch, CAPTAIN_TEMPLATES, chooseRoleModel, CreateAttempt, hexOf, isLocked, newCaptain, PAGES, pageSummary, routineDraft, routineFinished, routineSave, routineState } from "../src/lib/settings.ts";
import { tintOf } from "../src/lib/tint.ts";
import { addDays, isEventTrigger, localDate, nextRun, offsetFor, readTrigger, writeTrigger } from "../src/lib/triggers.ts";
import { axisMarks, mixParts } from "../src/lib/usage.ts";
import * as norm from "../src/protocol/normalize.ts";
import * as read from "../src/protocol/settings.ts";

const random = (n: number) => new Uint8Array(randomBytes(n));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function binary(): string {
  if (process.argv[2]) return process.argv[2];
  const service = fileURLToPath(new URL("../../src-tauri/service", import.meta.url));
  // A target folder of its own, so the desktop app never offers this build to real servers.
  const target = fileURLToPath(new URL("../../src-tauri/target/mobile-demo", import.meta.url));
  const built = spawnSync("cargo", ["build", "--target-dir", target, "--bin", "twanagent-server"], { cwd: service, stdio: "inherit" });
  if (built.status !== 0) throw new Error("Could not build the demo gateway.");
  return `${target}/debug/twanagent-server${process.platform === "win32" ? ".exe" : ""}`;
}

const gateway = spawn(binary(), ["mobile-demo", "--port", "0", "--pace", "80", "--control"], { stdio: ["pipe", "pipe", "inherit"] });
let output = "";
gateway.stdout.on("data", (d) => (output += d));
let exited = false;
gateway.on("exit", () => (exited = true));
process.on("exit", () => gateway.kill());

async function until<T>(what: string, get: () => T | undefined | null | false, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

const links = () => output.match(/twanagent:\/\/pair\?d=\S+(?=\r?\n)/g) ?? [];
let used = 0;
async function nextLink() {
  const all = await until("a pairing link", () => {
    if (exited) throw new Error("The demo gateway exited.");
    return links().length > used && links();
  });
  used = all.length;
  return p.parsePairingLink(all[all.length - 1]);
}
async function control(cmd: string) {
  const before = output.length;
  gateway.stdin.write(`${cmd}\n`);
  await until(cmd, () => output.slice(before).includes(`ok ${cmd}`));
}

const SETTINGS: p.Method[] = ["captain.setup", "captain.create", "captain.settings", "captain.tools", "captain.update_settings", "captain.memory_save", "captain.memory_delete", "captain.routine_save", "captain.routine_delete", "captain.routine_run"];
const METHODS: p.Method[] = [...SETTINGS, "ping", "hosts.list", "captains.list", "captain.open", "captain.history", "captain.close", "captain.send", "captain.stop", "captain.approve", "captain.choose", "captain.seen", "member.open", "captain.image", "captain.doc", "captain.models", "captain.set_model", "usage.accounts", "usage.history", "device.leave"];
const EVENTS: (keyof p.Events)[] = ["captains.changed", "hosts.changed", "captain.live", "captain.update", "member.update"];
const calls: { method: string; params: any; host?: string; result: any }[] = [];
const events: (p.Push & { data: any })[] = [];
let current: p.Session | null = null;
/** Spacing between calls while a step makes many in a row. */
let pace = 0;

/** Records what crosses a session. */
function tap(s: p.Session, main = true): p.Session {
  if (main) current = s;
  return {
    host: s.host, hosts: s.hosts, features: s.features, grant: s.grant, device: s.device, url: s.url,
    get closed() { return s.closed; },
    get heard() { return s.heard; },
    get waiting() { return s.waiting; },
    async call(method, params, host, timeout) {
      if (pace) await sleep(pace);
      const result = await s.call(method, params, host, timeout);
      calls.push({ method, params, host, result });
      return result;
    },
    onEvent(fn) { s.onEvent((e) => { events.push(e); fn(e); }); },
    onClose(fn) { s.onClose(fn); },
    close() { s.close(); },
  };
}

const dial = (c: p.Credentials, host = c.hosts[0], url = host.endpoints[0], gate?: p.DialGate) =>
  p.connect({ url, gate, identity: c.identity, deviceSeed: p.unb64(c.seed), random, auth: p.authFor(host, c) });

function client(creds: p.Credentials, initial?: p.Session) {
  const box = { creds: creds as p.Credentials | null, revoked: "" };
  const store: p.CredentialStore = { load: async () => box.creds, save: async (c) => void (box.creds = c), clear: async () => void (box.creds = null) };
  const disk = p.memoryDisk();
  const m = new p.Manager({
    creds, store, random, usageDisk: disk, initial: initial && tap(initial),
    dial: async (h, url, c, gate) => tap(await dial(c, h, url, gate), h.kind === "desktop"),
    onRevoked: (r) => (box.revoked = r),
    timing: { backoffMin: 400, backoffMax: 800, ping: 1000, memberPoll: 500 },
  });
  m.start();
  return { m, box, disk };
}

const step = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  console.log(`ok  ${name}`);
};
const recent = (at: number | undefined) => assert.ok(at && at > Date.now() - 86400000 && at < Date.now() + 60000, `timestamp ${at} is not recent unix ms`);
const event = (name: string, ok: (d: any, e: p.Push) => boolean = () => true, from = 0) => until(name, () => events.slice(from).find((e) => e.event === name && ok(e.data, e)));

function checkCaptain(c: any) {
  for (const k of ["id", "name", "project", "avatar", "color", "status", "status_text", "preview"]) assert.equal(typeof c[k], "string", k);
  for (const k of ["seed", "updated_at", "approvals", "members_active"]) assert.ok(Number.isInteger(c[k]), k);
  assert.equal(typeof c.unread, "boolean");
  assert.match(c.color, /^#[0-9a-f]{6}$/);
  assert.ok(["idle", "working", "needs_you", "error"].includes(c.status));
  recent(c.updated_at);
}
function checkMessage(m: any) {
  assert.ok(m.id && ["user", "captain", "member", "system"].includes(m.role));
  assert.equal(typeof m.text, "string");
  recent(m.at);
  for (const t of m.tools ?? []) assert.ok(t.name && t.label && ["running", "done", "error"].includes(t.status));
  if (m.card) assert.equal(readCard(m.card)?.kind, m.card.kind, `card ${m.card.kind} is readable`);
  assert.ok(m.text || m.tools?.length || m.card || m.images?.length);
  if (m.feed) assert.ok(norm.feed(m.feed.kind === "plan" && m.feed.plan ? { ...m.feed, ...m.feed.plan } : m.feed), `feed kind ${m.feed.kind} is known`);
  if (m.docs) checkDocs(m);
}

const spansIn = (blocks: Block[]): { doc?: p.Doc }[] =>
  blocks.flatMap((b): { doc?: p.Doc }[] => (b.t === "quote" ? spansIn(b.blocks) : b.t === "table" ? b.rows.flat(2) : b.t === "image" ? [b] : "spans" in b ? b.spans : []));
const refsIn = (spans: { doc?: p.Doc }[]) => spans.flatMap((s) => (s.doc ? [s.doc.ref] : []));
const tappable = (text: string, docs: DocIndex | null) => refsIn(spansIn(parseMarkdown(text, docs)));

/** Every ref a message lists is tappable where the app draws that message. */
function checkDocs(m: p.Message) {
  const docs = docIndex(m.docs)!;
  const seen = new Set<string>();
  const md = (t: string) => {
    const found = tappable(t, docs);
    assert.deepEqual(new Set(refsIn(unmark(markedPlain(t, docs), docs))), new Set(found), `preview of ${t}`);
    found.forEach((r) => seen.add(r));
  };
  const raw = (t: string) => refsIn(rawSpans(t, docs)).forEach((r) => seen.add(r));
  const whole = (t: string) => void (docs.get(t) && seen.add(t));
  const plan = (pl: p.Plan | null) => pl && [pl.title, ...pl.steps.map((s) => s.text)].forEach(raw);
  const card = (c: p.Card | undefined) => {
    const k = readCard(c);
    if (!k) return;
    if (k.kind === "plan") return plan(k.plan);
    raw(k.note);
    if (k.kind === "files") k.files.forEach((f) => (whole(f.path), raw(f.note)));
    if (k.kind === "findings") k.findings.forEach((f) => (whole(f.path), raw(f.title), raw(f.detail)));
  };
  const f = m.feed;
  if (!f) {
    md(m.text);
    card(m.card);
  } else if (f.kind === "captain" || f.kind === "brief") md(m.text);
  else if (f.kind === "steps") f.notes.forEach((n) => md(n.text));
  else if (f.kind === "card") card(m.card);
  else if (f.kind === "plan") plan(f.plan);
  else if (f.kind === "event") raw(f.type === "handoff" ? f.detail : f.subject);
  else if (f.kind === "child") [f.summary, f.task].forEach(md);
  else if (f.kind === "team")
    for (const r of f.runs) {
      r.work.paths.forEach(whole);
      r.cards.forEach(card);
      plan(r.plan);
      [r.report, r.task, ...r.notes.map((n) => n.text)].forEach(md);
    }
  for (const d of m.docs!) {
    assert.ok(d.id && d.name);
    assert.ok(seen.has(d.ref), `${d.ref} is tappable in ${JSON.stringify(m)}`);
  }
}

/** Reads a document through the client and checks that nothing sent was lost. */
async function readDoc(m: p.Manager, ref: p.DocRef, host?: string) {
  const got = await m.doc(ref);
  const sent = lastCall("captain.doc");
  assert.equal(sent.host, host);
  assert.deepEqual(Object.keys(sent.params).sort(), ref.member_id ? ["captain_id", "doc_id", "member_id"] : ["captain_id", "doc_id"]);
  assert.deepEqual(got, sent.result, "every field the gateway sends is read as is");
  assert.equal(got.id, ref.id);
  assert.ok(got.name && got.text && got.bytes >= Buffer.byteLength(got.text));
  recent(got.modified_at);
  const inside = new Set(refsIn(spansIn(parseDocument(got.text, docIndex(got.docs)))));
  for (const d of got.docs ?? []) {
    assert.ok(inside.has(d.ref), `${d.ref} is tappable in ${got.name}`);
    assert.equal(d.member_id, ref.member_id);
  }
  assert.equal(m.heldDoc(ref), got);
  return got;
}

const HOUR = 3600000;
const DAY = 24 * HOUR;
const PROVIDERS = ["xai", "anthropic", "minimax", "openai", "deepseek", "other"];
const lastCall = (method: p.Method) => calls.findLast((c) => c.method === method)!;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

function checkAmount(a: any) {
  assert.ok(Number.isInteger(a.tokens) && a.tokens >= 0, `tokens ${a.tokens}`);
  assert.ok(Number.isFinite(a.usd) && a.usd >= 0, `usd ${a.usd}`);
}
function checkGroups(gs: any[]) {
  gs.forEach((g, i) => {
    checkAmount(g);
    assert.ok(g.id && g.name && PROVIDERS.includes(g.provider));
    assert.ok(Number.isInteger(g.server_tokens) && g.server_tokens <= g.tokens);
    assert.equal(typeof g.priced, "boolean");
    if (i) assert.ok(gs[i - 1].tokens >= g.tokens, "groups are sorted by tokens");
  });
}
function checkReport(r: p.UsageReport, made: number, offset: number) {
  checkAmount(r);
  const hourly = r.range === "24h";
  assert.equal(r.buckets.length, hourly ? 24 : parseInt(r.range, 10));
  const span = hourly ? HOUR : DAY;
  r.buckets.forEach((b, i) => {
    checkAmount(b);
    assert.equal(b.at, r.buckets[0].at + i * span);
    for (const [id, part] of Object.entries(b.by_provider)) {
      assert.ok(PROVIDERS.includes(id));
      checkAmount(part);
    }
    assert.equal(sum(Object.values(b.by_provider).map((x) => x!.tokens)), b.tokens);
  });
  const last = r.buckets.at(-1)!.at;
  if (hourly) assert.equal(last + span, made, "hours end at generated_at");
  else assert.ok(last <= made && made < last + span, "the last bucket is today");
  if (!hourly) assert.equal((last + offset * 60000) % DAY, 0, "days start at midnight in the asked offset");
  checkGroups(r.providers);
  checkGroups(r.projects);
  for (const g of r.providers) {
    checkGroups(g.models);
    assert.ok(g.models.every((x) => x.provider === g.provider));
  }
  assert.equal(sum(r.buckets.map((b) => b.tokens)), r.tokens);
  assert.equal(sum(r.providers.map((g) => g.tokens)), r.tokens);
  assert.equal(mixParts(r).total, r.tokens);
  assert.ok(Number.isInteger(r.chats) && Number.isInteger(r.unpriced_tokens) && r.mix.saved_usd >= 0);
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
/** Text every host scrubs, so what it stores comes back locked. */
const SECRET = "The login uses password=example-only";

function checkRoutine(r: p.Routine) {
  assert.ok(r.id && r.title && r.prompt);
  const form = readTrigger(r.trigger);
  assert.ok(form, `trigger ${r.trigger} is known`);
  assert.equal(writeTrigger(form), r.trigger, "triggers are written the way the host stores them");
  if (r.last_run !== undefined) assert.ok(r.last_run > Date.now() - 7 * DAY && r.last_run < Date.now() + 60000);
  if (!r.enabled || isEventTrigger(r.trigger)) assert.equal(r.next_run, undefined);
  else assert.ok(r.next_run && r.next_run > Date.now() - 60000, "next_run is unix ms ahead");
  assert.ok(routineState(r));
}

/** Everything the gateway sent survives reading, and nothing extra is expected. */
function checkConfig(got: p.CaptainConfig, sent: any) {
  assert.deepEqual(plain(got), sent, "every field the gateway sends is read as is");
  checkCaptain(sent.captain);
  got.routines.forEach(checkRoutine);
  for (const x of got.memories) assert.ok(x.text && x.updated_at > Date.now() - 7 * DAY && x.updated_at < Date.now() + 60000);
  for (const page of PAGES) assert.ok(pageSummary(page.id, got));
}

/** Setup, creation, and settings on one host. */
async function checkSettings(m: p.Manager, side: p.Session, host: string, seeded: string, relay?: string) {
  const s = m.settings;
  const raw = (method: string, params: any) => (side.call as any)(method, params, relay) as Promise<any>;
  const listed = (id: string) => m.getState().captains.find((r) => r.captain.id === id && r.hostId === host)?.captain;
  const support = () => m.getState().hosts.find((h) => h.host.id === host)?.settings;
  const sent = (method: p.Method) => {
    const c = lastCall(method);
    assert.equal(c.host, relay, `${method} goes to the right host`);
    return c;
  };
  assert.equal(support(), relay ? "unknown" : "supported");

  // Setup.
  const setup = await s.setup(host);
  const wire = sent("captain.setup");
  assert.deepEqual(wire.params, {});
  assert.deepEqual(plain(setup), { ...wire.result, groups: norm.modelList(wire.result).groups });
  assert.equal(setup.groups.length, wire.result.groups.length);
  assert.equal(support(), "supported");
  assert.ok(setup.projects.length >= 2);
  for (const pr of setup.projects) assert.ok(pr.id && pr.name && !pr.id.includes("/") && !pr.name.includes("/"), "projects carry no path");
  assert.equal(setup.default_model, "grok-4.7");
  assert.deepEqual((await s.setup(host)).projects, setup.projects, "project ids hold");

  // Creation, retried with the same client id.
  const project = setup.projects.at(-1)!;
  const template = CAPTAIN_TEMPLATES.find((t) => t.routine?.trigger.startsWith("weekdays"))!;
  const body = newCaptain({ name: " Iris ", projectId: project.id, color: "dusk", seed: 77, job: template.job, model: "claude-haiku-4-5", routine: template.routine });
  const attempt = new CreateAttempt(() => s.newId());
  const ask = { client_id: attempt.idFor(host, body), ...body };
  const before = (await raw("captains.list", {})).captains.length;
  const made = await s.create(host, ask);
  assert.deepEqual(sent("captain.create").params, { ...ask, utc_offset_minutes: p.utcOffset() });
  assert.deepEqual(plain(made), sent("captain.create").result);
  checkCaptain(sent("captain.create").result.captain);
  const id = made.captain.id;
  assert.equal(made.warning, undefined);
  assert.deepEqual([made.captain.name, made.captain.project, made.captain.color_id, made.captain.color, made.captain.seed], ["Iris", project.name, "dusk", hexOf("dusk"), 77]);
  assert.ok(listed(id), "a new captain is listed at once");
  attempt.failed(true);
  assert.equal((await s.create(host, { ...ask, client_id: attempt.idFor(host, body) })).captain.id, id, "a retry makes no second captain");
  assert.equal((await raw("captains.list", {})).captains.length, before + 1);
  if (!relay) await assert.rejects(s.create(host, { ...ask, client_id: s.newId(), model: "no-such-model" }), { code: "not_found" });

  // The model, without opening the chat.
  const opened = calls.filter((c) => c.method === "captain.open").length;
  await s.loadModel(host, id);
  assert.deepEqual(s.view(id).model, sent("captain.models").result.current);
  assert.equal(s.view(id).model?.model, "claude-haiku-4-5");
  const groups = s.view(id).groups!;
  const want = preview(groups, s.view(id).model!, { model: "grok-4.7", effort: "medium" });
  assert.deepEqual(await s.setModel(host, id, { model: "grok-4.7", effort: "medium" }), want);
  await s.loadModel(host, id, true);
  assert.deepEqual(s.view(id).model, want);
  assert.equal(calls.filter((c) => c.method === "captain.open").length, opened);

  const config = (who = id) => s.view(who).config!;
  const load = async (who = id) => {
    await s.load(host, who);
    assert.equal(s.view(who).error, "");
    checkConfig(config(who), sent("captain.settings").result);
    return config(who);
  };
  const fresh = await load();
  assert.equal(fresh.job, template.job);
  assert.deepEqual([fresh.skills, fresh.connectors, fresh.max_followups, fresh.max_members, fresh.muted, fresh.role_models], [null, null, null, null, false, {}]);
  assert.deepEqual(fresh.routines.map((r) => [r.title, r.trigger, r.quiet, r.enabled, r.utc_offset_minutes]), [[template.routine!.title, template.routine!.trigger, true, true, p.utcOffset()]]);

  // Seeded settings.
  const seed = await load(seeded);
  assert.ok(seed.job && seed.skills?.length === 2 && seed.max_members === 3);
  assert.deepEqual([seed.rules.shell, seed.rules.commit, seed.rules.allow_commands, seed.rules.ask_commands], ["ask", "ask", ["git status", "npm test"], ["deploy"]]);
  assert.deepEqual(seed.role_models.reviewer, { model: "", effort: "high" });
  assert.deepEqual(seed.memories.map((x) => !!x.locked), [false, false, true]);
  assert.ok(!seed.memories[2].text.includes("example-only"));
  assert.deepEqual(seed.routines.map((r) => [r.title, r.trigger, r.enabled]), [["Morning check", "weekdays 09:00", true], ["Broken builds", "ci_failed", true], ["Weekly summary", "weekly fri 16:00", false]]);
  assert.deepEqual(seed.macros.map((x) => [x.id, x.name, x.ask_first, x.steps.map((y) => y.type), x.last_run?.status]), [[`macro-${seeded}`, "Deploy to staging", true, ["shell", "script", "ai"], "done"]]);
  assert.ok(seed.macros[0].last_run!.at > Date.now() - 7 * DAY);

  // Patching.
  await s.loadTools(host, id);
  const tools = s.view(id).tools!;
  assert.deepEqual(tools, sent("captain.tools").result);
  assert.ok(tools.skills.includes("code-review") && tools.connectors.includes("github"));
  const patch = async (change: p.SettingsPatch, now = true) => {
    const expected = applyPatch(config(), change);
    await s.update(host, id, change, now);
    assert.deepEqual(sent("captain.update_settings").params, { captain_id: id, patch: change, utc_offset_minutes: p.utcOffset() });
    checkConfig(config(), sent("captain.update_settings").result);
    const { captain: a, ...restA } = config();
    const { captain: b, ...restB } = expected;
    assert.deepEqual(restA, restB, "the host stores what the app showed");
    assert.deepEqual([a.name, a.color, a.color_id, a.seed], [b.name, b.color, b.color_id, b.seed]);
  };
  await patch({ name: "Iris II" }, false);
  assert.equal(listed(id)?.name, "Iris II");
  const n = events.length;
  await patch({ color_id: "aurora", seed: 2147483647 });
  await event("captains.changed", (d, e) => e.host === relay && d.captains.some((c: any) => c.id === id && c.color_id === "aurora" && c.name === "Iris II"), n);
  await patch({ job: "Watch the builds.\nReport briefly." }, false);
  await patch({ muted: true, max_followups: 0, max_members: 5, skills: ["code-review"], connectors: [] });
  await patch({ rules: { shell: "ask", edits: "allow", commit: "deny", mcp: "ask", routines: "deny", handoff: "ask" } });
  await patch({ rules: { allow_commands: ["npm test", "git status"], ask_commands: ["git push"] } }, false);
  const scout = chooseRoleModel(groups, undefined, "gpt-6-luna", want.effort)!;
  await patch({ role_models: { scout, wake: { model: "", effort: "low" } } });
  await patch({ rules: { shell: "" }, role_models: { scout: null }, skills: null, max_followups: null, max_members: null });
  const count = calls.length;
  await s.update(host, id, { muted: true, rules: { edits: "allow" } });
  assert.equal(calls.slice(count).filter((c) => c.method === "captain.update_settings").length, 0, "nothing unchanged is sent");
  assert.deepEqual((await load()).rules.edits, "allow");

  // Refused changes roll back.
  await assert.rejects(s.update(host, id, { role_models: { tester: { model: "no-such-model", effort: "" } } }), { code: "not_found" });
  await assert.rejects(s.update(host, id, { role_models: { tester: { model: "deepseek-flash", effort: "" } } }), { code: "unavailable" });
  await assert.rejects(s.update(host, id, { muted: false, skills: ["no-such-skill"] }), { code: "invalid" });
  assert.deepEqual([config().muted, config().skills, config().role_models.tester], [true, null, undefined]);
  await assert.rejects(raw("captain.update_settings", { captain_id: id, patch: { project: "x" } }), { code: "invalid" });
  await assert.rejects(raw("captain.update_settings", { captain_id: id, patch: { max_members: 7 } }), { code: "invalid" });
  await assert.rejects(raw("captain.settings", { captain_id: "nobody" }), { code: "not_found" });

  // Memories.
  const memories = (method: p.Method, who = id) => {
    assert.deepEqual(plain(config(who).memories), sent(method).result.memories);
    return config(who).memories;
  };
  await s.saveMemory(host, id, " Prefers short updates. ");
  const [note] = memories("captain.memory_save");
  assert.equal(note.text, "Prefers short updates.");
  recent(note.updated_at);
  await s.saveMemory(host, id, "Prefers very short updates.", note.id);
  assert.deepEqual(memories("captain.memory_save").map((x) => [x.id, x.text]), [[note.id, "Prefers very short updates."]]);
  await s.forget(host, id, note.id);
  assert.deepEqual(memories("captain.memory_delete"), []);
  await assert.rejects(raw("captain.memory_delete", { captain_id: id, memory_id: note.id }), { code: "not_found" });

  // Routines.
  const routines = (method: p.Method) => {
    assert.deepEqual(plain(config().routines), sent(method).result.routines);
    config().routines.forEach(checkRoutine);
    return config().routines;
  };
  await s.saveRoutine(host, id, routineSave({ ...routineDraft(), prompt: "Check the error rate." }));
  let r = routines("captain.routine_save").at(-1)!;
  assert.deepEqual([r.title, r.trigger, r.enabled, r.quiet, r.utc_offset_minutes], ["Check the error rate.", "daily 09:00", true, true, p.utcOffset()]);
  assert.equal(r.next_run, nextRun(r.trigger, r.utc_offset_minutes));
  const mine = () => config().routines.find((x) => x.id === r.id)!;
  const day = addDays(localDate(new Date()), 3);
  for (const trigger of ["every 45m", "every 2h", "weekdays 07:15", "weekly sun 23:30", "new_commit", "once new_pr", `once ${day} 14:30`]) {
    await s.saveRoutine(host, id, routineSave({ ...routineDraft(r), kept: "", form: readTrigger(trigger)! }, r));
    assert.deepEqual(sent("captain.routine_save").params, { captain_id: id, routine_id: r.id, trigger, utc_offset_minutes: offsetFor(trigger) });
    routines("captain.routine_save");
    r = mine();
    assert.deepEqual([r.trigger, r.utc_offset_minutes], [trigger, offsetFor(trigger)]);
    if (!trigger.startsWith("every") && !isEventTrigger(trigger)) assert.equal(r.next_run, nextRun(trigger, r.utc_offset_minutes));
  }
  await s.saveRoutine(host, id, routineSave({ ...routineDraft(r), title: "Errors", quiet: false }, r));
  assert.deepEqual([mine().title, mine().quiet, mine().next_run], ["Errors", false, r.next_run]);
  await s.toggleRoutine(host, id, r.id, false);
  routines("captain.routine_save");
  assert.equal(mine().enabled, false);
  await assert.rejects(s.saveRoutine(host, id, { prompt: "Late", trigger: "once 2020-01-01 09:00" }), { code: "invalid" });

  // A routine kept on another clock stays there until rescheduled.
  const far = p.utcOffset() > 0 ? p.utcOffset() - 300 : p.utcOffset() + 300;
  await raw("captain.routine_save", { captain_id: id, routine_id: r.id, trigger: "daily 10:00", enabled: true, utc_offset_minutes: far });
  await load();
  await s.toggleRoutine(host, id, r.id, false);
  await s.toggleRoutine(host, id, r.id, true);
  assert.equal(mine().utc_offset_minutes, far);
  await s.saveRoutine(host, id, routineSave({ ...routineDraft(mine()), rezone: true }, mine()));
  assert.equal(mine().utc_offset_minutes, p.utcOffset());

  // Locked fields.
  await assert.rejects(raw("captain.memory_save", { captain_id: seeded, memory_id: seed.memories[2].id, text: "x" }), { code: "forbidden" });
  await s.forget(host, seeded, seed.memories[2].id);
  assert.equal(memories("captain.memory_delete", seeded).length, 2);
  await s.update(host, id, { job: SECRET, rules: { allow_commands: ["login password=example-only"] } }, false);
  assert.ok(isLocked(config(), "job") && isLocked(config(), "rules.allow_commands") && !isLocked(config(), "rules.ask_commands"));
  assert.ok(!JSON.stringify(config()).includes("example-only"));
  await assert.rejects(raw("captain.update_settings", { captain_id: id, patch: { job: "x" } }), { code: "forbidden" });
  await assert.rejects(raw("captain.update_settings", { captain_id: id, patch: { rules: { allow_commands: [] } } }), { code: "forbidden" });
  await s.update(host, id, { job: "ignored", muted: false });
  assert.deepEqual(sent("captain.update_settings").params.patch, { muted: false }, "locked fields are never sent");
  await s.saveRoutine(host, id, { title: "Hidden", prompt: SECRET, trigger: `once ${day} 08:00`, quiet: false });
  const hidden = routines("captain.routine_save").at(-1)!;
  assert.deepEqual(hidden.locked, ["prompt"]);
  await assert.rejects(raw("captain.routine_save", { captain_id: id, routine_id: hidden.id, prompt: "x" }), { code: "forbidden" });
  await s.saveRoutine(host, id, routineSave({ ...routineDraft(hidden), kept: "", form: { ...readTrigger(hidden.trigger)!, time: "08:30" } }, hidden));
  await s.toggleRoutine(host, id, hidden.id, false);
  await s.toggleRoutine(host, id, hidden.id, true);

  // Running a one-time routine finishes it.
  await s.runRoutine(host, id, hidden.id);
  const ran = routines("captain.routine_run").find((x) => x.id === hidden.id)!;
  recent(ran.last_run);
  assert.ok(ran.last_status && routineFinished(ran));
  await s.deleteRoutine(host, id, r.id);
  assert.ok(!routines("captain.routine_delete").some((x) => x.id === r.id));
  assert.equal(support(), "supported", "a locked field doesn't mark the host as old");

  // The new captain opens, and changes reach its open chat.
  m.open(host, id);
  const chat = await until("new captain open", () => m.getState().chat?.phase === "live" && m.getState().chat?.chat);
  assert.equal(chat.captain.name, "Iris II");
  assert.deepEqual(chat.model, want);
  await s.update(host, id, { name: "Iris III" });
  assert.equal(m.getState().chat?.chat?.captain.name, "Iris III");
  await raw("captain.update_settings", { captain_id: id, patch: { name: "Iris IV" } });
  await until("rename from elsewhere", () => config().captain.name === "Iris IV" && listed(id)?.name === "Iris IV");
  await raw("captain.set_model", { captain_id: id, model: "grok-4.6" });
  await until("model from elsewhere", () => s.view(id).model?.model === "grok-4.6");
  assert.ok(findModel(groups, "grok-4.6"));
  await m.stopWork();
  m.close();
}

async function run() {
  const link = await nextLink();
  const opts = { random, name: "Integration", platform: "node" };
  // An address that never answers goes first; the race must not wait for it.
  const dead = "ws://10.255.255.1:8742/mobile/v1";
  const silent: p.SocketFactory = (url) => (url === dead ? { binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} } : p.defaultSocket(url));
  const began = Date.now();
  const { creds, session } = await p.pair({ ...link, endpoints: [dead, ...link.endpoints] }, { ...opts, socket: silent });
  assert.ok(Date.now() - began < 4000, "fallback is quick");
  const desk = session.host.id;
  await step("pair", async () => {
    assert.equal(session.host.kind, "desktop");
    assert.ok(session.features.includes("relay"));
    assert.equal(session.device.scope, "captains");
    assert.ok(output.includes(p.fingerprint(p.unb64(creds.identity))));
    // The demo opens a new offer right away, so a used code may also read as invalid.
    await assert.rejects(p.pair(link, opts), (e: any) => e.kind === "denied" && e.authenticated === true && ["expired", "invalid"].includes(e.code));
  });

  // A second session of the same device plays the desktop and makes raw calls.
  const side = tap(await dial(creds), false);
  side.onEvent(() => {});
  const { m, box, disk } = client(creds, session);
  const state = () => m.getState();
  const chat = () => state().chat!.chat!;
  const open = async (host: string, id: string) => {
    m.open(host, id);
    await until(`open ${id}`, () => state().chat?.captainId === id && state().chat?.phase === "live");
    return chat();
  };
  const listed = (id: string) => state().captains.find((r) => r.captain.id === id)?.captain;
  const texts = () => chat().messages.map((x) => x.text);
  const sameAsHost = async (id: string, host?: string) => {
    const full = await side.call("captain.open", { captain_id: id, limit: 200 }, host);
    await side.call("captain.close", { captain_id: id }, host);
    const held = chat().messages.map((x) => x.id);
    assert.deepEqual(held, full.messages.slice(-held.length).map((x) => x.id));
  };

  await step("ping, hosts, captains", async () => {
    recent((await side.call("ping", {})).at);
    const { hosts } = await side.call("hosts.list", {});
    assert.equal(hosts[0].id, desk);
    assert.ok(hosts.find((h) => h.id === "demo-relay")?.relay);
    for (const h of hosts) assert.equal(p.unb64(h.key).length, 32);
    (await side.call("captains.list", {})).captains.forEach(checkCaptain);
    (await side.call("captains.list", {}, "demo-relay")).captains.forEach(checkCaptain);
    await until("both hosts", () => state().captains.length === 6);
    assert.equal(state().hosts.find((h) => h.host.id === "demo-relay")?.phase, "relayed");
    assert.equal(listed("demo-juno-child")?.parent_id, "demo-juno");
  });

  await step("scope", async () => {
    const raw = side.call.bind(side) as (m: string, p: any, h?: string) => Promise<any>;
    await assert.rejects(raw("captain_control", { op: "list" }), { code: "forbidden" });
    await assert.rejects(raw("captain.send", { captain_id: "demo-juno", text: "x", client_id: "1", model: "m" }), { code: "invalid" });
    await assert.rejects(raw("captains.list", {}, "nowhere"), { code: "forbidden" });
    await assert.rejects(raw("captain.open", { captain_id: "real-m1" }, "demo-relay"), { code: "not_found" });
    await assert.rejects(raw("member.open", { captain_id: "real-vega", member_id: "real-m1" }, "demo-relay"), { code: "not_found" });
  });

  await step("usage accounts", async () => {
    assert.ok(session.features.includes("usage"));
    assert.equal(state().usageSupport, "supported");
    const got = await m.usageAccounts();
    const sent = lastCall("usage.accounts");
    assert.deepEqual([sent.params, sent.host], [{}, undefined]);
    assert.deepEqual(got, sent.result, "every field the gateway sends is read as is");
    recent(got.fetched_at);
    assert.ok(got.accounts.length > 0);
    assert.equal(new Set(got.accounts.map((a) => a.id)).size, got.accounts.length);
    for (const a of got.accounts) {
      assert.ok(a.id && a.name && PROVIDERS.includes(a.provider));
      assert.equal(typeof a.connected, "boolean");
      if (a.connected) recent(a.fetched_at);
      else assert.deepEqual([a.windows, a.balance_cents, a.fetched_at], [[], undefined, undefined]);
      for (const w of a.windows) {
        assert.ok(w.id && w.label && w.used_percent >= 0 && w.used_percent <= 100);
        if (w.resets_at !== undefined) assert.ok(w.resets_at > Date.now() && w.resets_at < Date.now() + 40 * DAY, "resets_at is unix ms ahead");
        if (w.window_ms !== undefined) assert.ok(w.window_ms >= HOUR && w.window_ms <= 40 * DAY);
      }
    }
    const now = Date.now();
    const views = accountViews(got.accounts, now, got.fetched_at);
    const kinds = new Set(views.map((v) => v.kind));
    for (const k of ["plan", "credits", "reconnect"] as const) assert.ok(kinds.has(k), `an account of kind ${k}`);
    assert.ok(!kinds.has("unknown"));
    assert.ok(headline(views, now).count > 0, "the seeded limits include one that runs out");

    const again = await m.usageAccounts(true);
    assert.deepEqual(lastCall("usage.accounts").params, { refresh: true });
    assert.ok(again.fetched_at >= got.fetched_at);
    assert.deepEqual(again.accounts.map((a) => a.id), got.accounts.map((a) => a.id));
  });

  await step("usage history", async () => {
    const got = await m.usageHistory();
    const sent = lastCall("usage.history");
    assert.deepEqual([sent.params, sent.host], [{ utc_offset_minutes: p.utcOffset() }, undefined]);
    assert.deepEqual(got, sent.result, "every field the gateway sends is read as is");
    recent(got.generated_at);
    assert.deepEqual(got.reports.map((r) => r.range), ["24h", "7d", "30d", "90d"]);
    got.reports.forEach((r, i) => {
      checkReport(r, got.generated_at, p.utcOffset());
      assert.ok(r.tokens > 0 && r.usd > 0 && r.chats > 0 && r.avg_turn_ms! > 0);
      if (i) assert.ok(r.tokens >= got.reports[i - 1].tokens || i === 1);
    });
    const all = got.reports[3];
    assert.ok(all.providers.some((g) => g.server_tokens > 0));
    assert.ok(all.projects.every((g) => g.provider === "other" && !g.name.includes("/")));
    assert.equal(axisMarks("7d", got.reports[1].buckets, Date.now()).at(-1), "Today");

    for (const offset of [-300, 330]) {
      const moved = await m.usageHistory(true, offset);
      assert.deepEqual(lastCall("usage.history").params, { refresh: true, utc_offset_minutes: offset });
      moved.reports.forEach((r) => checkReport(r, moved.generated_at, offset));
    }
  });

  await step("usage cache and scope", async () => {
    const raw = side.call.bind(side) as (m: string, p: any, h?: string) => Promise<any>;
    await assert.rejects(raw("usage.accounts", {}, "demo-relay"), { code: "invalid" });
    await assert.rejects(raw("usage.history", {}, "demo-relay"), { code: "invalid" });
    await assert.rejects(raw("usage.history", { utc_offset_minutes: 900 }), { code: "invalid" });

    const asked = () => calls.filter((c) => c.method.startsWith("usage.")).length;
    const before = asked();
    // Usage is answered beside other requests; both kinds arrive intact together.
    await Promise.all([m.usage.ensure(), m.usage.ensure(), current!.call("captains.list", {})]);
    assert.equal(asked(), before + 2);
    await m.usage.ensure();
    assert.equal(asked(), before + 2, "fresh usage comes from the cache");
    const held = m.usage.getState();
    assert.ok(held.accounts.data && held.history.data && !held.accounts.error && !held.history.error);

    const store: p.CredentialStore = { load: async () => creds, save: async () => {}, clear: async () => {} };
    const later = new p.Manager({ creds, store, random, usageDisk: disk });
    assert.equal(later.getState().usageSupport, "supported");
    assert.deepEqual(later.usage.getState(), held, "restored without a connection");

    await m.usage.refresh(["accounts"]);
    assert.deepEqual(lastCall("usage.accounts").params, { refresh: true });
  });

  await step("open, seen, history", async () => {
    assert.ok(listed("demo-atlas")?.unread);
    const c = await open(desk, "demo-atlas");
    c.messages.forEach(checkMessage);
    assert.ok(c.hasMore && c.plan && c.approvals.length === 1);
    c.members.forEach((x) => recent(x.started_at));
    recent(c.approvals[0].at);
    await event("captains.changed", (d) => d.captains.some((x: any) => x.id === "demo-atlas" && !x.unread));
    await m.loadOlder();
    assert.ok(chat().paged > 0 && !chat().hasMore);
    assert.equal(texts()[0], "Earlier note 1");
  });

  await step("documents", async () => {
    const wire = calls.find((c) => c.method === "captain.open")!.result.messages as p.Message[];
    for (const w of wire) if (w.docs) assert.deepEqual(chat().messages.find((x) => x.id === w.id)?.docs, w.docs);
    const said = chat().messages.find((x) => x.docs && x.text)!;
    const idx = docIndex(said.docs)!;
    assert.deepEqual(tappable(said.text, idx), ["docs/checkout.md", "docs/plans/index.md#rollout"]);
    const listed = chat().messages.find((x) => x.docs && x.card?.kind === "files")!;
    assert.deepEqual(listed.docs!.map((d) => [d.ref, d.id]), [["README.md", "demo-doc-readme"], ["docs/checkout.md", "demo-doc-checkout"]]);

    const ref = idx.get("docs/checkout.md")!;
    assert.deepEqual(ref, { id: "demo-doc-checkout", ref: "docs/checkout.md", name: "checkout.md", path: "docs/checkout.md" });
    assert.equal(m.heldDoc(ref), undefined);
    const checkout = await readDoc(m, ref);
    assert.deepEqual(checkout.docs!.map((d) => [d.ref, d.id]), [["plans/index.md#rollout", "demo-doc-index"]]);
    const index = await readDoc(m, checkout.docs![0]);
    assert.ok(findAnchor(chunk(parseDocument(index.text)), "rollout") >= 0);
    assert.equal(index.docs?.[0].id, "demo-doc-checkout");

    const file = chat().messages.flatMap((x) => x.images ?? []).find((i) => i.id === "demo-brief")!;
    assert.deepEqual([file.file, file.doc_id], [true, "demo-doc-brief"]);
    const brief = await readDoc(m, { id: file.doc_id!, name: file.name });
    assert.deepEqual([brief.name, brief.path], ["brief.md", undefined]);

    m.openMember("mem-1");
    const theirs = (await until("member", () => state().member?.detail)).messages;
    theirs.forEach(checkMessage);
    const own = theirs.flatMap((x) => x.docs ?? [])[0];
    assert.deepEqual([own.id, own.member_id], ["demo-doc-checkout", "mem-1"]);
    assert.equal((await readDoc(m, own)).text, checkout.text);
    m.closeMember();

    await assert.rejects(m.doc({ id: "nope", name: "nope.md" }), (e) => p.docGone(e) && (e as p.RpcError).code === "not_found");
    await assert.rejects(m.doc({ ...ref, id: "demo-doc-readme", member_id: "mem-1" }), { code: "not_found" });
    await assert.rejects(side.call("captain.doc", { captain_id: "demo-juno", doc_id: ref.id }), { code: "not_found" });
  });

  await step("member and approve", async () => {
    m.openMember("mem-2");
    await until("member", () => state().member?.detail);
    await m.approve("ap-1", true);
    await event("member.update", (d) => d.member.id === "mem-2" && d.member.status === "done");
    await until("member refresh", () => state().member?.detail?.member.status === "done");
    await until("approval gone", () => chat().approvals.length === 0 && texts().at(-1)!.includes("Approved"));
    await m.approve("ap-1", true); // conflict is swallowed
    m.closeMember();
    await sameAsHost("demo-atlas");
  });

  await step("send, live, queue, idempotency", async () => {
    await m.send("first");
    await event("captain.live", (d) => d.live.running);
    await m.send("second");
    await m.send("third");
    assert.deepEqual(state().chat!.pending.filter((x) => x.state === "queued").map((x) => x.text), ["second", "third"]);
    const again = calls.find((c) => c.method === "captain.send")!;
    assert.deepEqual(await side.call("captain.send", again.params), again.result);
    await until("queued delivered", () => texts().includes("second\n\nthird"));
    assert.equal(state().chat!.pending.length, 0);
    assert.equal(texts().filter((t) => t === "first").length, 1);
  });

  await step("stop", async () => {
    await m.send("fourth");
    await m.stopWork();
    await until("idle", () => !chat().live.running);
    assert.equal(state().chat!.pending[0]?.error, p.DROPPED);
    m.dropSend(state().chat!.pending[0].client_id);
    await sameAsHost("demo-atlas");
  });

  await step("reconnect with cursor after paging", async () => {
    const held = chat().messages.length;
    const n = calls.length;
    current!.close();
    await side.call("captain.send", { captain_id: "demo-atlas", text: "while away", client_id: "away" });
    await side.call("captain.stop", { captain_id: "demo-atlas" });
    assert.equal(state().chat?.phase, "stale");
    const resumed = await until("resume", () => calls.slice(n).find((c) => c.method === "captain.open"));
    assert.ok(resumed.params.cursor);
    assert.equal(resumed.result.reset, false);
    await until("caught up", () => state().chat?.phase === "live" && texts().at(-1) === "while away");
    assert.equal(chat().messages.length, held + 1);
    assert.ok(!chat().hasMore);
    await sameAsHost("demo-atlas");
    const junk = await side.call("captain.open", { captain_id: "demo-atlas", cursor: "junk" });
    assert.ok(junk.reset && junk.from === 0);
    await side.call("captain.close", { captain_id: "demo-atlas" });
  });

  await step("reset update", async () => {
    const n = events.length;
    await control("rewrite");
    const e = await event("captain.update", (d) => d.reset === true, n);
    assert.equal(e.data.has_more, true);
    await until("reset applied", () => chat().paged === 0 && chat().hasMore);
    await sameAsHost("demo-atlas");
  });

  await step("choose", async () => {
    const c = await open(desk, "demo-nova");
    c.messages.forEach(checkMessage);
    assert.ok(!c.messages.some((x) => x.feed), "older hosts keep the plain shape");
    assert.equal((await m.image(c.messages[0].images![0])).width, 800);
    await assert.rejects(side.call("captain.image", { captain_id: "demo-juno", image_id: "demo-shot" }), { code: "not_found" });
    assert.equal(c.choice?.recommended, "Contrast");
    await m.choose(c.choice!.id, ["Contrast"]);
    await until("answered", () => texts().includes("Contrast") && !chat().choice);
  });

  const R = "demo-relay";
  await step("model settings", async () => {
    const c = await open(R, "real-orion");
    assert.equal(c.model?.model, "grok-4.7");
    const groups = await m.models();
    assert.deepEqual(groups.map((g) => g.label), ["Grok", "Claude", "MiniMax", "OpenAI", "DeepSeek"]);
    for (const change of [{ model: "grok-4.7", effort: "xhigh", context_window: 500000 }, { model: "grok-4.5" }, { model: "claude-haiku-4-5" }, { model: "gpt-6-luna", effort: "none" }, { model: "MiniMax-M3" }]) {
      const expected = preview(groups, chat().model!, change);
      assert.deepEqual(await m.setModel(change), expected);
      assert.deepEqual(chat().model, expected);
    }
    await assert.rejects(m.setModel({ model: "deepseek-flash" }), { code: "unavailable" });
    await assert.rejects(m.setModel({ model: "grok-4.5", effort: "max" }), { code: "invalid" });
    await side.call("captain.set_model", { captain_id: "real-orion", model: "grok-4.6", effort: "low" }, R);
    await until("model changed elsewhere", () => chat().model?.model === "grok-4.6" && chat().model?.effort === "low");
    m.close();
  });

  await step("real mapper output", async () => {
    const c = await open(R, "real-orion");
    await m.loadOlder();
    chat().messages.forEach(checkMessage);
    assert.equal(c.captain.project, "release");
    assert.equal(tintOf(c.captain).color.id, "tide");
    assert.equal(c.captain.seed, 42);
    const cards = chat().messages.flatMap((x) => (x.card ? [readCard(x.card)!] : []));
    assert.deepEqual(cards.map((k) => k.kind), ["plan", "stats", "chart", "findings", "files"]);
    const [, stats, chart, findings, files] = cards as any[];
    assert.deepEqual(stats.stats[0], { label: "Changes", value: "12", change: "+3", tone: "good" });
    assert.equal(stats.note, "Since last week");
    assert.deepEqual([chart.chart, chart.unit, chart.points[1].value], ["line", "$", 9]);
    assert.deepEqual([findings.action, findings.findings[0]], ["Check", { title: "No rollback", detail: "Add one.", severity: "high", path: "deploy.sh:4" }]);
    assert.deepEqual(files.files[0], { path: "docs/changes.md", note: "New section" });
    const all = chat().messages;
    assert.ok(all.every((x) => x.feed));
    assert.deepEqual(all.at(-1)!.suggestions, ["Publish it"]);
    assert.equal(texts().filter((t) => t === "Ready to tag.").length, 1);
    assert.ok(!texts().some((t) => t.includes("Draft:")), "the draft beside suggest_replies is folded");
    const work = all.find((x) => x.feed?.kind === "steps")!;
    assert.equal(work.tools?.[0].label, "Build the release");
    assert.deepEqual(work.feed?.kind === "steps" && work.feed.notes, [{ at: 2, text: "Draft: ready to tag." }]);
    const report = all.find((x) => x.role === "member")!;
    assert.deepEqual([report.author, report.text], ["Changelog", "Collected **12 changes** in docs/changes.md."]);
    const run = latestRuns(all).get("real-m1")!;
    assert.deepEqual([run.name, run.role, run.outcome, run.report], ["Changelog", "scout", "done", report.text]);
    const plan = all.find((x) => x.feed?.kind === "plan")!.feed as any;
    assert.deepEqual([plan.current, plan.plan.steps[1].state, plan.plan.steps[1].member_id], [true, "waiting", "real-m2"]);
    assert.ok(layout(all, { busy: false, approvals: c.approvals, choice: null }).housed.has(c.approvals[0].id));

    const shot = work.images![0];
    assert.deepEqual([shot.width, shot.height, shot.url], [1200, 750, "http://localhost:5173/"]);
    assert.ok(!JSON.stringify(calls.at(-1)!.result).includes("attachments/"));
    assert.equal((await m.image(shot)).width, 800);
    assert.equal((await m.image(shot, true)).width, 1200);
    await assert.rejects(side.call("captain.image", { captain_id: "real-vega", image_id: shot.id }, R), { code: "not_found" });
    await assert.rejects(side.call("captain.image", { captain_id: "real-vega", image_id: shot.id, member_id: "real-m1" }, R), { code: "not_found" });
    await assert.rejects(side.call("captain.image", { captain_id: "real-orion", image_id: "../../store.db" }, R));
    assert.ok(!texts().includes("Working."));
    assert.equal(c.plan?.steps[1].member, "Tagger");
    const scout = c.members.find((x) => x.id === "real-m1")!;
    assert.deepEqual([scout.role, scout.status, scout.goal], ["scout", "done", "Ship the release"]);
    c.members.forEach((x) => recent(x.started_at));
    recent(scout.ended_at);
    assert.equal(c.approvals[0].title, "Run a command");
    assert.equal(c.approvals[0].desktop_only, undefined);
    recent(c.approvals[0].at);
  });

  await step("real documents over relay", async () => {
    const all = chat().messages;
    const team = all.find((x) => x.feed?.kind === "team" && x.docs)!;
    const listed = all.find((x) => x.card?.kind === "files")!;
    const ref = docIndex(team.docs)!.get("docs/changes.md")!;
    assert.deepEqual([ref.name, ref.path, ref.member_id], ["changes.md", "docs/changes.md", undefined]);
    assert.ok(!ref.id.includes("changes"), "ids are opaque");
    assert.equal(docIndex(listed.docs)!.get("docs/changes.md")?.id, ref.id);
    const run = latestRuns(all).get("real-m1")!;
    assert.deepEqual(tappable(reportLead(run.report, docIndex(team.docs)).lead, docIndex(team.docs)), ["docs/changes.md"]);

    const changes = await readDoc(m, ref, R);
    assert.equal(changes.path, "docs/changes.md");
    assert.match(changes.text, /^# Changes/);
    assert.equal(await m.doc(ref), changes, "an unchanged file keeps its copy");
    assert.equal(changes.docs, undefined, "a file the chat never names stays out of reach");

    const file = all.flatMap((x) => x.images ?? []).find((i) => i.file)!;
    assert.equal(file.name, "brief.md");
    const brief = await readDoc(m, { id: file.doc_id!, name: file.name }, R);
    assert.deepEqual([brief.name, brief.path], ["brief.md", undefined]);

    m.openMember("real-m1");
    const theirs = (await until("member", () => state().member?.memberId === "real-m1" && state().member?.detail)).messages;
    theirs.forEach(checkMessage);
    const own = theirs.flatMap((x) => x.docs ?? [])[0];
    assert.deepEqual([own.ref, own.member_id], ["docs/changes.md", "real-m1"]);
    assert.equal((await readDoc(m, own, R)).text, changes.text);
    assert.equal(docsIn("See docs/changes.md", docIndex(memberDocs("real-m1", theirs, all)))[0].id, own.id);
    m.closeMember();

    await assert.rejects(m.doc({ id: "docs/changes.md", name: "changes.md" }), { code: "not_found" });
    await assert.rejects(side.call("captain.doc", { captain_id: "real-vega", doc_id: ref.id }, R), { code: "not_found" });
  });

  await step("real approve and member stop over relay", async () => {
    m.openMember("real-m2");
    const d = await until("member", () => state().member?.detail);
    assert.equal(d.messages[0].role, "captain");
    assert.equal(d.messages[1].tools?.[0].label, "Read changes.md");
    await m.approve(chat().approvals[0].id, true);
    await event("member.update", (x, e) => e.host === R && x.member.status === "done");
    await until("report in the team card", () => latestRuns(chat().messages).get("real-m2")?.outcome);
    m.closeMember();
    await m.stopWork("real-m3");
    await until("member stopped", () => chat().members.find((x) => x.id === "real-m3")?.status === "stopped");
  });

  await step("real send, live, queue", async () => {
    const n = events.length;
    await m.send("hello");
    const live = await event("captain.live", (d) => d.live.running && d.live.tools.length > 0, n);
    assert.equal(live.data.live.status, "Running Check the build");
    assert.ok(live.data.live.activity);
    assert.equal(live.data.live.tools[0].label, "Check the build");
    await m.send("one");
    await m.send("two");
    await until("reply", () => texts().includes("Scripted answer to hello"));
    await until("queue delivered", () => texts().includes("one\n\ntwo"));
    assert.equal(state().chat!.pending.length, 0);
    await m.stopWork();
    await until("idle", () => !chat().live.running);
    await sameAsHost("real-orion", R);
  });

  await step("real hidden approval can only be denied", async () => {
    const a = (await open(R, "real-vega")).approvals[0];
    assert.equal(a.desktop_only, true);
    assert.ok(a.detail.includes("[hidden]"));
    await assert.rejects(m.approve(a.id, true), { code: "forbidden" });
    await assert.rejects(side.call("captain.approve", { captain_id: "real-vega", approval_id: a.id, allow: true }, R), { code: "forbidden", message: p.REVIEW_ON_DESKTOP });
    await m.approve(a.id, false);
  });

  await step("real choice", async () => {
    const c = await open(R, "real-vega");
    assert.equal(c.captain.child_phase, "active");
    assert.deepEqual([c.messages[0].text, c.messages[0].feed], ["Routine: Nightly", { kind: "note", detail: "Check regions." }]);
    const asked = () => (chat().messages.find((x) => x.text === "Which regions?")!.feed as any).ask;
    assert.deepEqual([asked().id, asked().open], [c.choice!.id, true]);
    assert.equal(texts().filter((t) => t === "Which regions?").length, 1);
    assert.deepEqual([c.choice?.multiple, c.choice?.recommended, c.choice?.options[0].detail], [true, "EU", "Frankfurt"]);
    await m.choose(c.choice!.id, ["EU", "US"]);
    await until("answered", () => asked().answered);
    assert.deepEqual(asked().picked, ["EU", "US"]);
    m.close();
    await until("closed", () => calls.some((x) => x.method === "captain.close" && x.host === R));
  });

  await step("settings", async () => {
    assert.ok(session.features.includes("settings"));
    // Its own device, with a fresh allowance for creating and running.
    const own = await p.pair(await nextLink(), opts);
    const other = client(own.creds, own.session);
    const raw = tap(await dial(own.creds), false);
    raw.onEvent(() => {});
    await until("both hosts", () => other.m.getState().captains.length === 6);
    pace = 110; // Stay inside the gateway's limit of 10 requests a second.
    await checkSettings(other.m, raw, desk, "demo-atlas");
    console.log("ok  settings on the desktop");
    await checkSettings(other.m, raw, R, "real-orion", R);
    console.log("ok  real settings over relay");
    pace = 0;
    assert.equal(await other.m.leave(), true);
    assert.equal(other.m.settings.view("demo-atlas").config, null, "leaving forgets settings");
    assert.equal(other.m.settings.heldSetup(desk), undefined);
  });

  await step("hosts.changed", async () => {
    await control("host");
    await event("hosts.changed");
    await until("new host", () => state().hosts.some((h) => h.host.id === "demo-extra"));
  });

  await step("direct server: pinning, refusal, removal", async () => {
    const direct = () => state().hosts.find((h) => h.host.name === "Direct server");
    await control("mispin");
    await until("wrong key refused", () => direct()?.error?.includes("key"));
    assert.ok(!state().hosts.some((h) => h.host.id === "demo-extra"));
    await control("drop");
    await until("dropped", () => !direct());
    await control("direct");
    await until("direct online", () => direct()?.phase === "online");
    const host = direct()!.host;
    const server = await dial(creds, host);
    assert.ok(!server.features.includes("usage"));
    await assert.rejects(server.call("usage.accounts", {}), { code: "forbidden" });
    const remote = norm.snapshot(await server.call("captain.open", { captain_id: "demo-orion" })).messages[0];
    checkMessage(remote);
    assert.deepEqual(remote.docs?.map((d) => [d.ref, d.id]), [["docs/nightly.md", "demo-doc-nightly"]]);
    const nightly = await server.call("captain.doc", { captain_id: "demo-orion", doc_id: "demo-doc-nightly" });
    assert.deepEqual(norm.docData(nightly), nightly);
    assert.equal(nightly.path, "docs/nightly.md");
    await server.call("captain.close", { captain_id: "demo-orion" });
    assert.ok(server.features.includes("settings"));
    assert.equal(direct()?.settings, "supported");
    const there = await server.call("captain.settings", { captain_id: "demo-orion" });
    checkConfig(read.captainConfig(there, "demo-orion")!, there);
    assert.equal(there.memories.find((x) => x.locked)?.id, "demo-orion-mem3");
    server.close();
    await control("refuse");
    await assert.rejects(dial(creds, host), { code: "unknown", authenticated: true });
    await until("refusal shown", () => direct()?.error?.includes("desktop"));
    assert.ok(box.creds && !box.revoked);
    await control("accept");
    await until("direct back", () => direct()?.phase === "online");
    await control("drop");
    await until("connected host dropped", () => !direct());
    assert.ok(!box.creds!.hosts.some((h) => h.id === host.id));
  });

  await step("idle connections don't lock the gateway out", async () => {
    const port = Number(new URL(session.url).port);
    const idle: Socket[] = [];
    for (let i = 0; i < 24; i++) {
      const s = tcp(port, "127.0.0.1").on("error", () => {});
      await new Promise((r) => s.once("connect", r));
      idle.push(s);
    }
    (await dial(creds)).close();
    idle.forEach((s) => s.destroy());
  });

  await step("leave", async () => {
    await until("ping", () => calls.filter((c) => c.method === "ping").length > 1);
    assert.equal(await m.leave(), true);
    assert.equal(box.creds, null);
    assert.equal(disk.files.size, 0, "leaving deletes cached usage");
    await until("other session closed", () => side.closed);
    await assert.rejects(dial(creds), { code: "revoked", authenticated: true });
  });

  await step("revoke", async () => {
    const second = await p.pair(await nextLink(), opts);
    const other = client(second.creds, second.session);
    await until("listed", () => other.m.getState().loaded);
    await control("revoke");
    await until("revoked", () => other.box.revoked);
    assert.equal(other.box.creds, null);
  });

  await step("pair by address", async () => {
    await nextLink();
    const address = p.shortAddress(session.url);
    const codes = () => [...output.matchAll(/Join code (\d{6})/g)].map((x) => x[1]);
    const ask = async () => {
      const before = codes().length;
      const seen = { code: "", approved: false };
      const j = p.pairByAddress(address, { ...opts, onCode: (a) => (seen.code = a.code), onApproved: () => (seen.approved = true) });
      j.done.catch(() => {});
      const shown = await until("code on the desktop", () => codes()[before]);
      assert.equal(seen.code, shown);
      return { j, seen };
    };
    assert.throws(() => p.pairByAddress("203.0.113.9", { ...opts, onCode() {} }), { code: "public" });

    let { j, seen } = await ask();
    await assert.rejects(p.pairByAddress(address, { ...opts, onCode() {} }).done, { code: "busy" });
    await control("decline");
    await assert.rejects(j.done, { code: "declined" });

    ({ j } = await ask());
    j.cancel();
    await assert.rejects(j.done, { kind: "cancelled" });
    await sleep(200);

    ({ j, seen } = await ask());
    await control("approve");
    await until("approved", () => seen.approved);
    j.confirm();
    const third = await j.done;
    assert.equal(third.creds.identity, creds.identity);
    assert.equal(third.session.device.scope, "captains");
    assert.ok(third.session.features.includes("liveness"));

    const other = client(third.creds, third.session);
    const view = () => other.m.getState().hosts[0];
    await until("listed", () => other.m.getState().loaded);
    assert.equal(view().route?.address, address);
    await control("learn");
    await until("learned endpoint", () => other.box.creds!.hosts[0].endpoints.includes("ws://127.0.0.2:8742/mobile/v1"));

    const manual = await other.m.addAddress(desk, `localhost:${new URL(session.url).port}`);
    await until("moved to the manual address", () => view().route?.url === manual.url);
    other.m.setPreferTailscale(true);
    assert.ok(other.box.creds!.prefer_tailscale && other.box.creds!.manual?.[desk]);
    other.m.removeAddress(desk, manual.url);
    other.m.networkChanged("wifi");
    await until("back on the listed address", () => view().route?.url === session.url);
    assert.equal(await other.m.leave(), true);
  });

  for (const name of METHODS) assert.ok(calls.some((c) => c.method === name), `method ${name} exercised`);
  for (const name of EVENTS) assert.ok(events.some((e) => e.event === name), `event ${name} received`);
  for (const e of events) if (e.event === "captain.update") norm.update(e.data).messages?.forEach(checkMessage);
}

let code = 0;
try {
  await run();
  console.log("Integration passed.");
} catch (e) {
  console.error(e);
  code = 1;
}
gateway.stdin.end();
await Promise.race([new Promise((r) => gateway.once("exit", r)), sleep(3000)]);
process.exit(code);
