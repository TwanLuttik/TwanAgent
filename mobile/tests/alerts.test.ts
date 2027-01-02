import assert from "node:assert/strict";
import { test } from "node:test";
import { Background, WATCH_AFTER, Watcher, type BackgroundHost } from "../src/alerts/background.ts";
import { bind } from "../src/alerts/bind.ts";
import { installClock, type After } from "../src/alerts/clock.ts";
import { hold, NOTHING, notices, REPEAT, SUMMARY } from "../src/alerts/coalesce.ts";
import { categoryOf, detect, emptyMemory, FORGET, isOwn, parseMemory, STALE, type CaptainEvent, type Context, type EventKind } from "../src/alerts/events.ts";
import { Notifier, type NoticeCenter } from "../src/alerts/notifier.ts";
import { memoryDisk, Pipeline, type Frame } from "../src/alerts/pipeline.ts";
import { advance, begin, progressOf, SETTLE, START_GRACE } from "../src/alerts/work.ts";
import type { ClientFeed } from "../src/client/types.ts";
import { demoClient } from "../src/demo/backend.ts";
import { DEFAULT_PREFS, parseAppPrefs, PrefStore } from "../src/lib/prefs.ts";
import * as norm from "../src/protocol/normalize.ts";
import type { Captain } from "../src/protocol/types.ts";
import { random, until } from "./fake-gateway.ts";

const T = 1_800_000_000_000;
const cap = (id: string, extra: Record<string, unknown> = {}) => norm.captain({ id, name: id.toUpperCase(), project: "p", status: "idle", updated_at: T - 1000, ...extra });
const rich = (id: string, news: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => cap(id, { ...extra, news: { id: "", ...news } });

/** Feeds lists of one host and returns the kinds that came out. */
function tracker() {
  let memory = emptyMemory("me");
  let now = T;
  return {
    step(list: Captain[], ctx: Partial<Context> = {}, host = "h") {
      now += 1000;
      const d = detect(memory, host, list, { now, ...ctx });
      memory = d.memory;
      return d;
    },
    kinds(list: Captain[], ctx: Partial<Context> = {}, host = "h") {
      return this.step(list, ctx, host).events.map((e) => e.kind);
    },
    wait: (ms: number) => void (now += ms),
    restart: () => void (memory = parseMemory(JSON.stringify(memory), "me")),
  };
}

test("news is read tolerantly", () => {
  assert.equal(cap("a").news, undefined);
  assert.equal(cap("a", { news: "x" }).news, undefined);
  const n = rich("a", { id: "1", kind: "hologram", text: "t", at: 5, muted: true, ask: { id: "q", kind: "?", text: "why" } }).news!;
  assert.deepEqual(n, { id: "1", kind: "finished", text: "t", at: 5, muted: true, ask: { id: "q", kind: "question", text: "why" } });
});

test("the first list of each host is only a baseline", () => {
  const t = tracker();
  assert.deepEqual(t.kinds([rich("a", { id: "1", kind: "reply", text: "old", at: T }), cap("b", { status: "needs_you", approvals: 1 })]), []);
  assert.deepEqual(t.kinds([cap("c", { status: "error" })], {}, "other"), []);
  // A captain that shows up later is new too.
  assert.deepEqual(t.kinds([rich("z", { id: "9", kind: "reply", text: "hi", at: T })]), []);
});

test("replies, failures, and findings fire once", () => {
  const t = tracker();
  t.step([rich("a")]);
  assert.deepEqual(t.kinds([rich("a", {}, { status: "working", status_text: "Reading" })]), []);
  assert.deepEqual(t.kinds([rich("a", {}, { status: "working", status_text: "Writing" })]), []);
  const done = [rich("a", { id: "r1", kind: "reply", text: "All set", at: T })];
  const [e] = t.step(done).events;
  assert.deepEqual([e.kind, e.category, e.text, e.hostId, e.name], ["reply", "replies", "All set", "h", "A"]);
  assert.deepEqual(t.kinds(done), []);
  t.restart();
  assert.deepEqual(t.kinds(done), []);
  // Flapping back to an older id stays quiet.
  assert.deepEqual(t.kinds([rich("a")]), []);
  assert.deepEqual(t.kinds(done), []);
  const [f] = t.step([rich("a", { id: "r2", kind: "error", text: "Couldn't continue: boom", at: T }, { status: "error" })]).events;
  assert.deepEqual([f.kind, f.category, f.text], ["failure", "failures", "boom"]);
  const [g] = t.step([rich("a", { id: "r3", kind: "findings", text: "Pick", at: T })]).events;
  assert.deepEqual([g.kind, g.category], ["findings", "attention"]);
});

test("news waits for work to settle and skips what was read or is stale", () => {
  const t = tracker();
  t.step([rich("a")]);
  const n = { id: "a1", kind: "finished", text: "Done", at: T };
  assert.deepEqual(t.kinds([rich("a", { ...n, pending: true })]), []);
  assert.deepEqual(t.kinds([rich("a", n)]), ["finished"]);
  assert.deepEqual(t.kinds([rich("a", { ...n, id: "a2", seen: true })]), []);
  assert.deepEqual(t.kinds([rich("a", { ...n, id: "a3", at: T - STALE - 1 })]), []);
  assert.deepEqual(t.kinds([rich("a", { ...n, id: "a4" })], { stopped: new Set(["a"]) }), []);
  t.step([rich("a", { ...n, id: "a5" }, { unread: true })]);
  assert.deepEqual(t.step([rich("a", { ...n, id: "a5", seen: true })]).settled, [{ captainId: "a", why: "read" }]);
  t.wait(FORGET + 1);
  assert.deepEqual(t.kinds([rich("a", { ...n, id: "a6", at: T + FORGET })]), []);
});

test("asks fire once each and settle when answered", () => {
  const t = tracker();
  t.step([rich("a")]);
  const asking = (id: string, n: number) => [rich("a", { ask: { id, kind: "approval", text: "ls" } }, { status: "needs_you", approvals: n })];
  const [e] = t.step(asking("x", 1)).events;
  assert.deepEqual([e.kind, e.count, e.text], ["approval", 1, "ls"]);
  assert.deepEqual(t.kinds(asking("x", 1)), []);
  assert.deepEqual(t.kinds(asking("y", 2)), ["approval"]);
  assert.deepEqual(t.kinds(asking("w", 1)), []);
  assert.deepEqual(t.step([rich("a", {}, { status: "working" })]).settled, [{ captainId: "a", why: "answered" }]);
  assert.deepEqual(t.kinds([rich("a", { ask: { id: "q", kind: "question", text: "Which?" } }, { status: "needs_you" })]), ["question"]);
});

test("older hosts: inferred from status without echoing the user", () => {
  const t = tracker();
  const c = (extra: Record<string, unknown>) => [cap("a", extra)];
  t.step(c({ preview: "Earlier" }));
  // The user's own message from the desktop.
  assert.deepEqual(t.kinds(c({ preview: "Please fix it", updated_at: T })), []);
  assert.deepEqual(t.kinds(c({ preview: "Please fix it", status: "working", updated_at: T })), []);
  assert.deepEqual(t.kinds(c({ preview: "Fixed", updated_at: T + 1 })), ["reply"]);
  // Stopped without a reply.
  t.step(c({ preview: "Again", status: "working", updated_at: T + 2 }));
  assert.deepEqual(t.kinds(c({ preview: "Again", updated_at: T + 3 })), []);
  t.step(c({ preview: "Again", status: "working", members_active: 2, updated_at: T + 4 }));
  assert.deepEqual(t.kinds(c({ preview: "Team done", updated_at: T + 5 })), ["finished"]);
  assert.deepEqual(t.kinds(c({ preview: "Team done", unread: true, updated_at: T + 6 })), ["finished"]);
  assert.deepEqual(t.kinds(c({ preview: "Couldn't continue: no", status: "error", updated_at: T + 7 })), ["failure"]);
  assert.deepEqual(t.kinds(c({ preview: "Which one?", status: "needs_you", updated_at: T + 8 })), ["question"]);
  assert.deepEqual(t.kinds(c({ preview: "Which one?", status: "needs_you", updated_at: T + 9 })), []);

  const mine = { mine: new Set(["a"]), sent: () => ["Do the thing"] };
  t.step(c({ preview: "Base", updated_at: T + 10 }));
  assert.deepEqual(t.kinds(c({ preview: "Do the thing", updated_at: T + 11 }), mine), []);
  assert.deepEqual(t.kinds(c({ preview: "Did it", updated_at: T + 12 }), mine), ["reply"]);
  // Upgrading the host starts over.
  assert.deepEqual(t.kinds([rich("a", { id: "r", kind: "reply", text: "Did it", at: T })]), []);
});

test("own messages are recognized through flattening", () => {
  assert.ok(isOwn("Fix the bug now", ["Fix the **bug**\nnow"]));
  const long = "word ".repeat(60);
  assert.ok(isOwn(`${long.slice(0, 139)}…`, [long]));
  assert.ok(isOwn("one two", ["one", "two"]));
  assert.ok(!isOwn("Fixed it", ["Fix it"]));
});

test("memory of another pairing or broken memory is ignored", () => {
  const m = detect(emptyMemory("a"), "h", [cap("x")], { now: T }).memory;
  assert.deepEqual(parseMemory(JSON.stringify(m), "a"), m);
  assert.deepEqual(parseMemory(JSON.stringify(m), "b"), emptyMemory("b"));
  assert.deepEqual(parseMemory("{", "a"), emptyMemory("a"));
});

const ev = (captainId: string, kind: EventKind = "reply"): CaptainEvent => ({ id: `${captainId}${kind}`, kind, category: categoryOf(kind), hostId: "h", captainId, name: captainId, project: "", text: "hello", count: 0, at: T, mine: false });

test("bursts coalesce", () => {
  let h = hold(NOTHING, [ev("a")], T);
  h = hold(h, [ev("a", "question"), ev("a")], T + 100);
  assert.deepEqual(h.events.map((e) => e.kind), ["question"]);
  assert.ok(h.due < T + 2500);
  for (let i = 1; i < 20; i++) h = hold(h, [ev("b")], T + i * 500);
  assert.ok(h.due <= T + 6000);

  const rung = new Map();
  assert.equal(notices([ev("a")], T, rung)[0].quiet, false);
  assert.equal(notices([ev("a")], T + 1000, rung)[0].quiet, true);
  assert.equal(notices([ev("a", "failure")], T + 2000, rung)[0].quiet, false);
  assert.equal(notices([ev("a")], T + 2000 + REPEAT, rung)[0].quiet, false);

  const many = notices(["a", "b", "c", "d"].map((i) => ev(i)).concat(ev("e", "approval")), T, new Map());
  assert.deepEqual(many.map((n) => n.id), ["captain:e", SUMMARY]);
  assert.equal(many[1].title, "4 captains finished");
  assert.equal(many[1].body, "a, b and 2 more");
});

function fakeTime() {
  let now = T;
  let timers: { at: number; fn: () => void }[] = [];
  const after: After = (ms, fn) => {
    const t = { at: now + ms, fn };
    timers.push(t);
    return { cancel: () => void (timers = timers.filter((x) => x !== t)) };
  };
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    now: () => now,
    after,
    settle,
    async pass(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= now);
        if (!due.length) break;
        timers = timers.filter((t) => t.at > now);
        due.forEach((t) => t.fn());
        await settle();
      }
      await settle();
    },
  };
}

function rig(disk = memoryDisk()) {
  const time = fakeTime();
  const log: string[] = [];
  const prefs = { ...DEFAULT_PREFS };
  const center: NoticeCenter = {
    permission: async () => "granted",
    request: async () => "granted",
    post: async (n) => void log.push(`post ${n.captainId || n.id} ${n.kind}`),
    clear: async (id) => void log.push(`clear ${id}`),
    clearAll: async () => void log.push("clear all"),
  };
  const pipeline = new Pipeline({ owner: "me", disk, now: time.now });
  const notifier = new Notifier({ center, prefs: () => prefs, granted: () => true, after: time.after, now: time.now });
  pipeline.attach(notifier);
  const list = (...captains: Captain[]) => pipeline.list({ hostId: "h", captains, fresh: false });
  return { time, log, prefs, pipeline, notifier, list, disk };
}
const said = (id: string, n: string, more = {}) => rich(id, { id: n, kind: "reply", text: `said ${n}`, at: T, ...more });

test("notifier respects the screen, prefs, and mute", async () => {
  const r = rig();
  r.list(rich("a"), rich("b"), rich("c"));
  r.pipeline.setPresence({ viewing: "a" });
  r.list(said("a", "1"), said("b", "1"), said("c", "1", { muted: true }));
  await r.time.pass(3000);
  assert.deepEqual(r.log.splice(0), ["clear a", "post b reply"]);

  // Opening the chat clears it, also while an event is still held.
  r.list(said("a", "1"), said("b", "2"), said("c", "1"));
  r.pipeline.setPresence({ viewing: "b" });
  await r.time.pass(3000);
  assert.deepEqual(r.log.splice(0), ["clear b"]);

  // The same chat in the background does notify.
  r.pipeline.setPresence({ foreground: false });
  r.list(said("a", "1"), said("b", "3"), said("c", "1"));
  await r.pipeline.flush();
  assert.deepEqual(r.log.splice(0), ["post b reply"]);
  r.pipeline.setPresence({ foreground: true });
  await r.time.settle();
  assert.deepEqual(r.log.splice(0), ["clear b"]);

  r.prefs.alertReplies = false;
  r.list(said("a", "2"), said("b", "3"), said("c", "1"));
  await r.pipeline.flush();
  assert.deepEqual(r.log, []);

  // A restart doesn't repeat anything.
  const again = rig(r.disk);
  again.list(said("a", "2"), said("b", "3"), said("c", "1"));
  await again.pipeline.flush();
  assert.deepEqual(again.log, []);
  await again.pipeline.close(true);
  assert.deepEqual(again.log, ["clear all"]);
  assert.equal(r.disk.text, null);
});

test("other sinks see every event and can't break the pipeline", () => {
  const r = rig();
  r.prefs.alerts = false;
  const frames: Frame[] = [];
  r.pipeline.attach({ frame: () => { throw new Error("x"); } });
  r.pipeline.attach({ frame: (f) => void frames.push(f) });
  r.list(rich("a"));
  r.pipeline.act({ kind: "send", hostId: "h", captainId: "a", text: "go" });
  r.list(rich("a", {}, { status: "working" }));
  assert.ok(frames.at(-1)!.captains[0].mine && r.pipeline.active());
  r.list(said("a", "1"));
  const f = frames.at(-1)!;
  assert.ok(f.events[0].mine);
  assert.equal(f.ended[0].outcome, "done");
  assert.ok(!r.pipeline.active());
  r.pipeline.reach([]);
  assert.equal(r.pipeline.activity[0].online, false);
});

test("jobs end after settling or when nothing starts", () => {
  const jobs = begin([], { kind: "send", hostId: "h", captainId: "a" }, T);
  const idle = () => ({ hostId: "h", phase: "idle" as const, online: true });
  assert.equal(advance(jobs, idle, [], T + 1000).jobs.length, 1);
  assert.equal(advance(jobs, idle, [], T + START_GRACE).ended.length, 1);
  let r = advance(jobs, () => ({ ...idle(), phase: "working" }), [], T + 1000);
  r = advance(r.jobs, idle, [], T + 2000);
  assert.equal(r.jobs.length, 1);
  assert.equal(advance(r.jobs, idle, [], T + 2000 + SETTLE).ended[0].outcome, "done");
  const plan = { title: "", steps: [{ text: "a", status: "done" as const }, { text: "b", status: "active" as const }] };
  assert.ok(progressOf(0, plan) >= 0.5 && progressOf(1e9, plan) < 1 && progressOf(1e9, null) < 1);
  assert.equal(progressOf(0, null, 0.4), 0.4);
});

function host() {
  const log: string[] = [];
  const h: BackgroundHost = {
    canWatch: true,
    arm: (o) => void log.push(`arm ${o.linger} ${o.refresh}`),
    release: () => void log.push("release"),
    refreshed: (ok) => void log.push(`refreshed ${ok}`),
    watch: async (w) => (log.push(`watch ${w.title}`), true),
    progress: () => void log.push("progress"),
    unwatch: (ok) => void log.push(`unwatch ${ok}`),
  };
  const feed: ClientFeed = { onList: () => () => {}, onAction: () => () => {}, setBackground: () => {}, sync: async () => (log.push("sync"), true), suspend: () => void log.push("suspend") };
  return { h, feed, log };
}

test("background time is held only while something runs", async () => {
  const r = rig();
  const { h, feed, log } = host();
  const watcher = new Watcher({ host: h, on: () => false, after: r.time.after, now: r.time.now });
  const bg = new Background(h, true, r.time.after);
  bg.use({ feed, start: () => void log.push("start"), pipeline: r.pipeline, watcher, suspends: true });
  r.list(rich("a"));
  bg.update();
  assert.deepEqual(log.splice(0), ["start", "arm false true"]);
  await bg.handle("background");
  assert.deepEqual(log.splice(0), ["suspend", "release"]);

  const done = bg.handle("refresh");
  await r.time.settle();
  r.list(said("a", "1"));
  await r.time.pass(2000);
  await done;
  assert.deepEqual(log.splice(0), ["sync", "suspend", "refreshed true"]);
  assert.deepEqual(r.log, ["post a reply"]);

  await bg.handle("foreground");
  assert.deepEqual(log.splice(0), ["start"]);
  r.list(rich("a", {}, { status: "working" }));
  bg.update();
  assert.deepEqual(log.splice(0), ["arm true true"]);
  await bg.handle("background");
  await bg.handle("tick");
  assert.deepEqual(log, []);
  await bg.handle("expiring");
  assert.deepEqual(log.splice(0), ["suspend", "release"]);

  await bg.handle("foreground");
  await bg.handle("background");
  r.list(said("a", "2"));
  log.length = 0;
  for (let i = 0; i < 3; i++) await bg.handle("tick");
  assert.deepEqual(log, ["suspend", "release"]);
});

test("continued processing follows only work started here", async () => {
  const r = rig();
  const { h, log } = host();
  const watcher = new Watcher({ host: h, on: () => true, after: r.time.after, now: r.time.now });
  r.pipeline.attach(watcher);
  r.list(rich("a"), rich("b"));
  const busy = (id: string) => rich(id, {}, { status: "working" });
  r.list(rich("a"), busy("b"));
  await r.time.pass(WATCH_AFTER);
  assert.deepEqual(log, []);

  // A quick reply asks for nothing.
  r.pipeline.act({ kind: "send", hostId: "h", captainId: "a", text: "x" });
  r.list(said("a", "1"), busy("b"));
  await r.time.pass(WATCH_AFTER);
  assert.deepEqual(log, []);

  r.pipeline.act({ kind: "send", hostId: "h", captainId: "a", text: "y" });
  r.list(busy("a"), busy("b"));
  await r.time.pass(WATCH_AFTER);
  assert.deepEqual(log.splice(0), ["watch A is working"]);
  await r.time.pass(6000);
  r.pipeline.tick();
  r.list(rich("a", { id: "2", kind: "error", text: "no", at: T }, { status: "error" }), busy("b"));
  assert.deepEqual(log.splice(0), ["progress", "unwatch false"]);

  r.pipeline.act({ kind: "send", hostId: "h", captainId: "a", text: "z" });
  r.list(busy("a"), busy("b"));
  await r.time.pass(WATCH_AFTER);
  watcher.ended();
  r.pipeline.act({ kind: "stop", hostId: "h", captainId: "a" });
  assert.deepEqual(log, ["watch A is working"]);
});

test("the clock fires overdue timers once", () => {
  let now = 0;
  const inner = new Map<number, () => void>();
  let n = 0;
  const add = (fn: () => void) => (inner.set(++n, fn), n);
  const del = (id: number) => void inner.delete(id);
  const g: any = { setTimeout: add, setInterval: add, clearTimeout: del, clearInterval: del };
  const clock = installClock(g, () => now);
  const out: string[] = [];
  g.setTimeout((x: string) => out.push(x), 100, "a");
  g.clearTimeout(g.setTimeout(() => out.push("never"), 50));
  const i = g.setInterval(() => out.push("i"), 200);
  now = 250;
  clock.pump();
  clock.pump();
  assert.deepEqual(out, ["a", "i"]);
  inner.get(i)!();
  assert.deepEqual(out, ["a", "i"]);
  g.clearInterval(i);
  assert.equal(clock.size, 0);
  clock.remove();
  assert.equal(g.setTimeout, add);
});

test("prefs survive a failed read", async () => {
  assert.equal(parseAppPrefs('{"alerts":false}').alerts, false);
  assert.equal(parseAppPrefs("{}").alertFailures, true);
  let locked = true;
  let disk = JSON.stringify({ alerts: false });
  const p = new PrefStore(DEFAULT_PREFS, async () => { if (locked) throw new Error("locked"); return disk; }, parseAppPrefs, (t) => (disk = t));
  await p.ready;
  assert.ok(!p.loaded);
  p.set({ haptics: false });
  await p.ready;
  assert.equal(disk, '{"alerts":false}');
  locked = false;
  await p.reload();
  assert.deepEqual([p.get().alerts, p.get().haptics, parseAppPrefs(disk).alerts], [false, false, false]);
});

test("the client's feed drives the pipeline, relayed hosts included", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  const pipeline = new Pipeline({ owner: "demo", disk: memoryDisk() });
  const events: CaptainEvent[] = [];
  pipeline.attach({ frame: (f) => void events.push(...f.events) });
  bind(c, pipeline);
  assert.ok(await c.feed!.sync(3000));
  await until(() => c.getState().captains.length === 8);
  assert.equal(pipeline.activity.length, 8);
  assert.equal(events.length, 0);
  c.open("desk", "lyra");
  await until(() => c.getState().chat?.phase === "live");
  c.feed!.setBackground(true);
  await c.send("Check the build");
  assert.equal(pipeline.working.length, 1);
  await until(() => events.length > 0, 10000);
  assert.deepEqual([events[0].captainId, events[0].kind, events[0].mine], ["lyra", "reply", true]);
  c.feed!.suspend();
  assert.ok(pipeline.activity.every((a) => !a.online));
  assert.equal(c.getState().captains.length, 8);
  assert.ok(await c.feed!.sync(3000));
  assert.equal(events.length, 1);
});
