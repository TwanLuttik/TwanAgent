import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { After } from "../src/alerts/clock.ts";
import { ASK_FOR, BUDGET, captainLink, dismiss, due, EMPTY, engaged, finalFor, fit, follow, packAvatar, parseCaptainLink, ranked, restore, rgbInt, sameState, save, SHOW_AFTER, sizeOf, stateFor, stepsOf, unpackAvatar, within, type Board } from "../src/alerts/live.ts";
import { CONFIRM, LiveSink, STALE_AFTER, type LiveCenter } from "../src/alerts/live-sink.ts";
import type { LiveState } from "../src/alerts/live.ts";
import { detailOf, memoryDisk, Pipeline, type Frame } from "../src/alerts/pipeline.ts";
import { LOST, SETTLE } from "../src/alerts/work.ts";
import { captainAvatarFrame } from "../src/lib/avatar.ts";
import { DEFAULT_PREFS, parseAppPrefs } from "../src/lib/prefs.ts";
import { tintOf } from "../src/lib/tint.ts";
import * as norm from "../src/protocol/normalize.ts";
import type { Captain, Plan } from "../src/protocol/types.ts";

const T = 1_800_000_000_000;
const cap = (id: string, extra: Record<string, unknown> = {}, news: Record<string, unknown> = {}) => norm.captain({ id, name: id.toUpperCase(), project: "Atlas", color: "#7c5cff", seed: 42, status: "idle", updated_at: T, ...extra, news: { id: "", ...news } });
const busy = (id: string, extra: Record<string, unknown> = {}, news: Record<string, unknown> = {}) => cap(id, { status: "working", status_text: "Reading files", ...extra }, news);
const plan: Plan = { title: "p", steps: [{ text: "One", status: "done" }, { text: "Two", status: "active" }, { text: "Skip", status: "skipped" }, { text: "Three", status: "todo" }] };

function fakeTime() {
  let now = T;
  let timers: { at: number; fn: () => void }[] = [];
  const after: After = (ms, fn) => {
    const t = { at: now + ms, fn };
    timers.push(t);
    return { cancel: () => void (timers = timers.filter((x) => x !== t)) };
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    now: () => now,
    after,
    settle,
    jump: (ms: number) => void (now += ms),
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const t = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!t || t.at > end) break;
        now = Math.max(now, t.at);
        timers = timers.filter((x) => x !== t);
        t.fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

/** Runs frames through the pure mapping. */
function board() {
  const time = fakeTime();
  const p = new Pipeline({ owner: "me", disk: memoryDisk(), now: time.now });
  const r = {
    b: EMPTY as Board,
    viewing: null as string | null,
    p,
    list: (...captains: Captain[]) => p.list({ hostId: "h", captains, fresh: false }),
    pass: (ms: number) => time.jump(ms),
    ids: (current?: string) => ranked(r.b, { current, viewing: r.viewing }).map((t) => t.id),
    state: () => stateFor(ranked(r.b, { viewing: r.viewing }), "twanagent", time.now()),
    now: time.now,
  };
  p.attach({ frame: (f: Frame) => void (r.b = follow(r.b, f, r.viewing)) });
  return r;
}

test("the extension target follows the bundle id and is added once", () => {
  const p = createRequire(import.meta.url)("../plugins/with-captain-live.js");
  assert.equal(p.extensionId("x.y.dev"), "x.y.dev.live");
  assert.ok(readFileSync(new URL("../scripts/common.sh", import.meta.url), "utf8").includes('"$(bundle_id).live"'));
  let n = 0;
  const o: any = {
    PBXProject: { R: { mainGroup: "G", productRefGroup: "P", targets: [{ value: "A" }] } },
    PBXGroup: { G: { children: [] }, P: { children: [] } },
    PBXNativeTarget: { A: { productType: '"com.apple.product-type.application"', buildConfigurationList: "L", buildPhases: [{ value: "S" }, { value: "X" }], dependencies: [] } },
    PBXResourcesBuildPhase: { S: {} },
    XCConfigurationList: { L: { buildConfigurations: [{ value: "C" }] } },
    XCBuildConfiguration: { C: { name: "Release", buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: "16.4" } } },
  };
  const project = { hash: { project: { rootObject: "R", objects: o } }, generateUuid: () => `U${++n}` };
  p.addTarget(project, { bundleId: "x.y.live", files: ["A.swift"] });
  p.addTarget(project, { bundleId: "x.y.dev.live", files: ["A.swift"] });
  assert.equal(o.PBXProject.R.targets.length, 2);
  const t = o.PBXNativeTarget[o.PBXProject.R.targets[1].value];
  const settings = o.XCBuildConfiguration[o.XCConfigurationList[t.buildConfigurationList].buildConfigurations[0].value].buildSettings;
  assert.equal(settings.PRODUCT_BUNDLE_IDENTIFIER, '"x.y.dev.live"');
  assert.equal(settings.CODE_SIGN_ENTITLEMENTS, undefined);
  assert.ok(o.PBXCopyFilesBuildPhase[o.PBXNativeTarget.A.buildPhases[1].value]);
});

test("every state field exists in Swift", () => {
  const swift = readFileSync(new URL("../modules/captain-alerts/ios/CaptainActivity.swift", import.meta.url), "utf8");
  const fields = [...swift.matchAll(/^    var (\w+):/gm)].map((m) => m[1]).sort();
  const r = board();
  r.list(busy("a"));
  assert.deepEqual(Object.keys(r.state()!).sort(), fields);
});

test("links round-trip and reject strangers", () => {
  const t = { hostId: "srv 1", captainId: "a/b&c", name: "Zoë + co" };
  assert.deepEqual(parseCaptainLink(captainLink("twanagent", t)), t);
  assert.deepEqual(parseCaptainLink(captainLink("twanagent-dev", t)), t);
  assert.deepEqual(parseCaptainLink("twanagent://captain?id=x"), { hostId: "", captainId: "x", name: "" });
  for (const bad of ["", null, "https://captain?id=x", "twanagent://pair?d=x", "twanagent://captain?host=h", "twanagent://captain?id=%E0%A4%A", "twanagent://captains?id=x"]) assert.equal(parseCaptainLink(bad), null);
});

test("the avatar packs losslessly and the state stays small", () => {
  const px = packAvatar(42);
  assert.equal(px.length, 512);
  assert.deepEqual(unpackAvatar(px), captainAvatarFrame(42, 0));
  const r = board();
  r.list(busy("a", { name: "船長".repeat(80), project: "🚀".repeat(80), status_text: "\"quoted\" \\ ".repeat(60) }), busy("b"), busy("c"), busy("d"), busy("e"));
  const s = r.state()!;
  assert.ok(sizeOf(s) <= BUDGET, `${sizeOf(s)}`);
  assert.ok(s.pixels);
  const huge = within({ ...s, id: "x".repeat(3000) });
  assert.ok(sizeOf(huge) <= BUDGET);
  assert.equal(huge.link, "twanagent://");
  assert.ok(!/[\ud800-\udfff]/.test(fit("🚀".repeat(100), 50).replace(/🚀/g, "")));
});

test("state carries look, step, progress, and count", () => {
  const r = board();
  r.list(busy("a", { color_id: "dusk", members_active: 2 }));
  let s = r.state()!;
  const tint = tintOf({ color: "", color_id: "dusk" });
  assert.deepEqual([s.name, s.project, s.phase, s.status, s.total, s.count, s.members], ["A", "Atlas", "working", "Reading files", 0, 1, 2]);
  assert.deepEqual([s.from, s.to, s.mark], [rgbInt(tint.color.from), rgbInt(tint.color.to), rgbInt(tint.markRgb)]);
  assert.equal(s.since, T / 1000);
  assert.deepEqual(parseCaptainLink(s.link), { hostId: "h", captainId: "a", name: "A" });

  r.p.chat({ captainId: "a", plan, detail: detailOf({ live: { running: true, status: "", text: "", tools: [], activity: "Running tests" }, members: [] }) });
  s = r.state()!;
  assert.deepEqual([s.status, s.done, s.total], ["Two", 1, 3]);
  r.p.chat({ captainId: "a", plan: null, detail: { status: "Running tests", member: "", began: 0 } });
  assert.equal(r.state()!.status, "Running tests");
  r.p.chat(null);
  r.list(busy("a", { status_text: "2 members working", members_active: 2 }), busy("b"));
  s = r.state()!;
  assert.deepEqual([s.count, s.others.length], [2, 1]);
  assert.ok(sameState(s, { ...s, updated: 1 }));
  assert.equal(stepsOf({ title: "", steps: [{ text: "x", status: "done" }] }).total, 0);
});

test("the most relevant captain leads", () => {
  const r = board();
  r.list(busy("a"), cap("b"), cap("c"), busy("m", {}, { muted: true }), cap("q", { status: "needs_you" }));
  assert.deepEqual(r.ids(), ["a"]);
  r.pass(1000);
  r.list(busy("a"), busy("b"), busy("c", { parent_id: "a" }));
  assert.deepEqual(r.ids(), ["b", "a"]);
  assert.deepEqual(r.ids("a"), ["a", "b"]);
  r.p.act({ kind: "send", hostId: "h", captainId: "a" });
  assert.deepEqual(r.ids("b"), ["a", "b"]);
  r.list(busy("a"), cap("b", { status: "needs_you", approvals: 1 }, { ask: { id: "1", kind: "approval", text: "Deploy?" } }), cap("c"));
  assert.deepEqual(r.ids(), ["b", "a"]);
  const s = r.state()!;
  assert.deepEqual([s.phase, s.label, s.status], ["asking", "Needs approval", "Deploy?"]);
  r.pass(ASK_FOR + 1);
  r.list(busy("a"), cap("b", { status: "needs_you", approvals: 1 }, { ask: { id: "1", kind: "approval", text: "Deploy?" } }));
  assert.deepEqual(r.ids(), ["a"]);
});

test("work settles, fails, or is dismissed", () => {
  const r = board();
  r.list(busy("a"), cap("b"));
  assert.deepEqual(due(ranked(r.b), r.now()), { now: false, wait: SHOW_AFTER });
  r.list(cap("a"), cap("b"));
  assert.deepEqual(r.ids(), ["a"]);
  r.pass(SETTLE);
  r.list(cap("a"), cap("b"));
  assert.deepEqual(r.ids(), []);
  assert.equal(finalFor(r.b.tracks, "a", "twanagent", r.now())!.phase, "done");

  r.list(busy("a"), busy("b"));
  r.list(cap("a", { status: "error" }, { id: "e", kind: "error", text: "disk full", at: T }), cap("b", {}, { id: "f", kind: "reply", text: "ok", at: T }));
  const end = finalFor(r.b.tracks, "b", "twanagent", r.now())!;
  assert.deepEqual([end.id, end.phase, end.status], ["a", "failed", "Disk full"]);

  r.list(busy("a"), cap("b"));
  r.b = dismiss(r.b);
  r.list(busy("a"), cap("b"));
  assert.deepEqual(r.ids(), []);
  const kept = restore(save(r.b, "me", T), "me", T);
  assert.deepEqual([kept.shown, kept.board.hushed, kept.board.tracks[0].id], [T, ["a"], "a"]);
  assert.deepEqual(restore(save(r.b, "me", T), "other", T).board, EMPTY);
  assert.equal(ranked(engaged(r.b, "a", T)).length, 1);
  r.list(cap("a"), cap("b"));
  assert.deepEqual(r.b.hushed, []);
});

function center() {
  const c = {
    log: [] as string[],
    left: null as { owner: string; state: LiveState } | null,
    shown: null as LiveState | null,
    owner: "",
    stale: 0,
    allow: true,
    answer: "ok" as "ok" | "later" | "off",
    gone: () => {},
  };
  const api: LiveCenter = {
    scheme: "twanagent",
    enabled: () => c.allow,
    adopt: async () => c.left,
    start: async (owner, s, stale) => {
      c.log.push(`start ${s.id}`);
      if (c.answer === "ok") Object.assign(c, { owner, shown: s, stale });
      return c.answer;
    },
    update: async (s, stale) => {
      if (!c.shown) return false;
      c.log.push(`update ${s.id} ${s.status}`);
      Object.assign(c, { shown: s, stale });
      return true;
    },
    end: async (s, linger) => {
      c.log.push(s ? `end ${s.phase} ${linger}` : "end");
      c.shown = c.left = null;
    },
    onDismiss: (fn) => ((c.gone = fn), () => (c.gone = () => {})),
  };
  return { c, api };
}

function rig(o: { disk?: ReturnType<typeof memoryDisk>; sys?: ReturnType<typeof center>; foreground?: boolean; owner?: string } = {}) {
  const time = fakeTime();
  const sys = o.sys ?? center();
  const disk = o.disk ?? memoryDisk();
  const p = new Pipeline({ owner: o.owner ?? "me", disk: memoryDisk(), now: time.now });
  p.setPresence({ foreground: o.foreground ?? true });
  const pref = { on: true as boolean | null };
  const sink = new LiveSink({ center: sys.api, disk, owner: o.owner ?? "me", on: () => pref.on, after: time.after, now: time.now });
  p.attach(sink);
  const list = async (...captains: Captain[]) => {
    p.list({ hostId: "h", captains, fresh: false });
    await time.settle();
  };
  const send = async (id: string) => {
    p.act({ kind: "send", hostId: "h", captainId: id });
    await time.settle();
  };
  return { time, c: sys.c, sys, disk, p, pref, sink, list, send, log: () => sys.c.log.splice(0) };
}

test("starts at once for own work, later for other work, only in the foreground", async () => {
  const r = rig();
  await r.list(cap("a"), busy("b"));
  assert.deepEqual(r.log(), []);
  await r.time.pass(SHOW_AFTER);
  assert.deepEqual(r.log(), ["start b"]);
  assert.equal(r.c.stale, r.time.now() + STALE_AFTER);
  assert.ok(r.p.wants());
  await r.list(cap("a"), cap("b"));
  await r.time.pass(SETTLE);
  assert.deepEqual(r.log(), ["end"]);
  await r.send("a");
  assert.deepEqual(r.log(), ["start a"]);
  assert.equal(r.c.shown!.status, "Starting…");

  const away = rig({ foreground: false });
  await away.list(busy("a"));
  await away.time.pass(10000);
  assert.deepEqual(away.log(), []);
  away.c.answer = "later";
  away.p.setPresence({ foreground: true });
  await away.time.settle();
  away.c.answer = "ok";
  await away.time.pass(10000);
  assert.deepEqual(away.log(), ["start a", "start a"]);
});

test("updates are throttled, confirmed, and flushed", async () => {
  const r = rig();
  await r.list(busy("a"));
  await r.send("a");
  r.log();
  await r.list(busy("a", { status_text: "One" }));
  await r.list(busy("a", { status_text: "Two" }));
  assert.deepEqual(r.log(), []);
  await r.time.pass(3000);
  assert.deepEqual(r.log(), ["update a Two"]);
  await r.time.pass(CONFIRM);
  assert.deepEqual(r.log(), ["update a Two"]);
  assert.equal(r.c.stale, r.time.now() + STALE_AFTER);
  r.p.setPresence({ foreground: false });
  await r.list(busy("a", { status_text: "Three" }));
  await r.p.flush();
  assert.deepEqual(r.log(), ["update a Three"]);
  await r.list(cap("a", {}, { id: "1", kind: "reply", text: "All set", at: r.time.now() }));
  assert.deepEqual(r.log(), ["end done 120000"]);
  assert.ok(!r.p.wants());
});

test("turning it off, unpairing, and losing the host end it", async () => {
  const r = rig();
  await r.list(busy("a"));
  await r.send("a");
  r.log();
  r.pref.on = false;
  r.p.refresh();
  await r.time.settle();
  assert.deepEqual(r.log(), ["end"]);
  r.pref.on = true;
  r.p.refresh();
  await r.time.settle();
  assert.deepEqual(r.log(), ["start a"]);
  r.p.reach([]);
  await r.time.settle();
  await r.time.pass(LOST + 100);
  assert.deepEqual(r.log(), ["end"]);
  await r.list(busy("a"));
  await r.send("a");
  r.log();
  await r.p.close(true);
  assert.deepEqual(r.log(), ["end"]);
  assert.equal(r.disk.text, null);
  assert.equal(parseAppPrefs("{}").liveActivity, DEFAULT_PREFS.liveActivity);
  assert.equal(parseAppPrefs('{"liveActivity":false}').liveActivity, false);
});

test("a dismissal holds until new work", async () => {
  const r = rig();
  await r.list(busy("a"));
  await r.time.pass(SHOW_AFTER);
  r.log();
  r.c.shown = null;
  r.c.gone();
  await r.list(busy("a", { status_text: "More" }));
  await r.time.pass(20000);
  assert.deepEqual(r.log(), []);
  const again = rig({ disk: r.disk, sys: r.sys });
  await again.list(busy("a"));
  await again.time.pass(20000);
  assert.deepEqual(again.log(), []);
  await again.send("a");
  assert.deepEqual(again.log(), ["start a"]);
});

test("leftovers are adopted or cleaned up after a relaunch", async () => {
  const first = rig();
  await first.list(busy("a"));
  await first.send("a");
  const left = { owner: first.c.owner, state: first.c.shown! };
  const text = first.disk.text!;

  const sys = center();
  sys.c.left = left;
  sys.c.shown = left.state;
  const disk = memoryDisk();
  disk.write(text);
  const r = rig({ disk, sys, foreground: false });
  assert.ok(r.p.wants());
  r.time.jump(60000);
  await r.list(busy("a", { status_text: "Later" }));
  assert.deepEqual(r.log(), ["update a Later"]);
  assert.equal(r.c.shown!.since, left.state.since);

  const other = center();
  other.c.left = left;
  const o = rig({ sys: other, owner: "someone else" });
  await o.time.settle();
  assert.deepEqual(o.log(), ["end"]);

  // Gone without the app ending it: dismissed meanwhile.
  const d = memoryDisk();
  d.write(text);
  const g = rig({ disk: d });
  await g.list(busy("a"));
  await g.time.pass(10000);
  assert.deepEqual(g.log(), []);
});
