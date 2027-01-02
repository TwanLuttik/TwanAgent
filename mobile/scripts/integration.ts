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
import { latestRuns, layout } from "../src/lib/feed.ts";
import { preview } from "../src/lib/models.ts";
import { tintOf } from "../src/lib/tint.ts";
import * as norm from "../src/protocol/normalize.ts";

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

const METHODS: p.Method[] = ["ping", "hosts.list", "captains.list", "captain.open", "captain.history", "captain.close", "captain.send", "captain.stop", "captain.approve", "captain.choose", "captain.seen", "member.open", "captain.image", "captain.models", "captain.set_model", "device.leave"];
const EVENTS: (keyof p.Events)[] = ["captains.changed", "hosts.changed", "captain.live", "captain.update", "member.update"];
const calls: { method: string; params: any; host?: string; result: any }[] = [];
const events: (p.Push & { data: any })[] = [];
let current: p.Session | null = null;

/** Records what crosses a session. */
function tap(s: p.Session, main = true): p.Session {
  if (main) current = s;
  return {
    host: s.host, hosts: s.hosts, features: s.features, grant: s.grant, device: s.device, url: s.url,
    get closed() { return s.closed; },
    get heard() { return s.heard; },
    get waiting() { return s.waiting; },
    async call(method, params, host, timeout) {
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
  const m = new p.Manager({
    creds, store, random, initial: initial && tap(initial),
    dial: async (h, url, c, gate) => tap(await dial(c, h, url, gate), h.kind === "desktop"),
    onRevoked: (r) => (box.revoked = r),
    timing: { backoffMin: 400, backoffMax: 800, ping: 1000, memberPoll: 500 },
  });
  m.start();
  return { m, box };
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
    await assert.rejects(p.pair(link, opts), { kind: "denied", code: "expired", authenticated: true });
  });

  // A second session of the same device plays the desktop and makes raw calls.
  const side = tap(await dial(creds), false);
  side.onEvent(() => {});
  const { m, box } = client(creds, session);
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
