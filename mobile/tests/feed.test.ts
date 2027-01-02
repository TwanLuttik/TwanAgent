import assert from "node:assert/strict";
import { test } from "node:test";
import { Pictures } from "../src/client/images.ts";
import { demoClient } from "../src/demo/backend.ts";
import { demoRun, fixtures } from "../src/demo/fixtures.ts";
import { findingsRequest } from "../src/lib/cards.ts";
import { childState, fitImage, GRACE_MS, isFeed, latestRuns, layout, readRequest, reportLead, runNow, stepState, teamFacts } from "../src/lib/feed.ts";
import * as norm from "../src/protocol/normalize.ts";
import type { Approval, FeedItem, Member, Message } from "../src/protocol/types.ts";

const T0 = new Date(2026, 5, 1, 10).getTime();
let n = 0;
const msg = (feed: FeedItem, min = 0, extra: Partial<Message> = {}): Message => ({ id: `m${++n}`, role: "captain", author: "C", text: "hi", at: T0 + min * 60000, feed, ...extra });
const member = (status: Member["status"], extra: Partial<Member> = {}): Member => ({ id: "b", name: "Builder", role: "builder", status, goal: "Build", activity: "", started_at: T0, ...extra });
const approval: Approval = { id: "a", who: "Builder", member_id: "b", title: "Run", detail: "", at: T0 };
const idle = { busy: false, approvals: [], choice: null };

test("layout groups, marks breaks, and holds trailing steps", () => {
  const list = [msg({ kind: "user" }), msg({ kind: "captain" }, 1), msg({ kind: "captain" }, 2), msg({ kind: "captain" }, 60), msg({ kind: "steps", count: 1, notes: [], trailing: true }, 61, { feed: { kind: "steps", count: 1, notes: [], trailing: true, untimed: true } })];
  const l = layout(list, idle);
  assert.deepEqual(l.slots.map((s) => !!s.mark), [true, false, false, true, false]);
  assert.deepEqual(l.slots.map((s) => [s.prev, s.next]), [[false, false], [false, true], [true, false], [false, false], [false, false]]);
  const busy = layout(list, { ...idle, busy: true });
  assert.equal(busy.trailing, list[4]);
  assert.equal(busy.slots.length, 4);
  const done = [msg({ kind: "captain" }, 0, { suggestions: ["Yes"] })];
  assert.deepEqual(layout(done, idle).replies, ["Yes"]);
  assert.deepEqual(layout(done, { ...idle, busy: true }).replies, []);
});

test("prompts live in their cards", () => {
  const old = msg({ kind: "team", runs: [demoRun(member("done"), { outcome: "done" })] });
  const now = msg({ kind: "team", runs: [demoRun(member("working"), { key: "k2" })] });
  const ask = msg({ kind: "captain", ask: { id: "q", open: true, answered: false, picked: [] } });
  const l = layout([old, now, ask], { busy: false, approvals: [approval], choice: { id: "q", question: "?", options: [], multiple: false } });
  assert.equal(l.housed.get("a"), now.id);
  assert.equal(l.asking, ask.id);
  assert.equal(latestRuns([old, now]).get("b")?.key, "k2");
});

test("run state follows live members", () => {
  const run = demoRun(member("working"));
  const at = (m: Member[], a: Approval[] = [], now = T0 + 1000) => runNow(run, new Map(m.map((x) => [x.id, x])), a, false, T0, now).state;
  assert.equal(at([member("working")]), "working");
  assert.equal(at([member("queued")]), "queued");
  assert.equal(at([member("working")], [approval]), "waiting");
  assert.equal(at([]), "working");
  assert.equal(at([], [], T0 + GRACE_MS + 1), "lost");
  assert.equal(at([member("failed", { ended_at: T0 + 5 })]), "failed");
  assert.equal(runNow({ ...run, outcome: "done" }, new Map(), [approval], false, T0).state, "done");
  assert.deepEqual(teamFacts(["working", "done", "waiting"]), { facts: "1 working · 1 waiting", finished: 1 });
});

test("reports, plans, requests, children", () => {
  assert.deepEqual(reportLead("Short."), { lead: "Short.", more: false });
  assert.deepEqual(reportLead(`## Result\n\nIt works.\n\n${"More detail. ".repeat(40)}`), { lead: "It works.", more: true });
  assert.equal(stepState({ text: "x", status: "active" }, false), "paused");
  const req = readRequest(findingsRequest({ title: "Issues", action: "Fix" }, [{ title: "Broken", detail: "", severity: "high", path: "src/a.ts:3" }], "Rev"));
  assert.deepEqual(req, { action: "Fix", source: "Issues", from: "Rev", items: [{ title: "Broken", path: "src/a.ts:3" }] });
  assert.equal(readRequest("hello"), null);
  assert.equal(childState({ kind: "child", id: "k", task: "", summary: "", phase: "" }), "deleted");
  assert.equal(childState({ kind: "child", id: "k", task: "", summary: "", phase: "active" }), "waiting");
  const box = fitImage(1280, 800, 320, 400);
  assert.deepEqual(box, { width: 320, height: 200 });
});

test("wire shapes", () => {
  assert.equal(norm.message({ id: "1", feed: { kind: "hologram" } }).feed, undefined);
  assert.equal(isFeed([norm.message({ id: "1", text: "old" })]), false);
  const f = norm.feed({ kind: "plan", title: "P", steps: [{ text: "a", status: "active", state: "waiting", member_id: "b" }], current: true, moving: true });
  assert.ok(f?.kind === "plan" && f.plan.steps[0].state === "waiting" && f.current);
  const t = norm.feed({ kind: "team", runs: [{ id: "b", report: "ok", outcome: "weird", images: [{ id: "i", url: "file:///etc/passwd" }] }] });
  assert.ok(t?.kind === "team" && t.runs[0].outcome === "done" && t.runs[0].images[0].url === undefined);
  assert.equal(norm.imageData({ mime: "image/svg+xml", data: "AAAA" }), null);
  assert.equal(norm.imageData({ mime: "image/png", data: "<x>" }), null);
  assert.equal(norm.live({ running: true, activity: "C is typing" }).activity, "C is typing");
});

test("pictures load once and a few at a time", async () => {
  const p = new Pictures();
  let calls = 0, active = 0, peak = 0;
  const get = async () => {
    calls++;
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return { mime: "image/png", data: "AAAA", width: 1, height: 1 };
  };
  await Promise.all(["a", "a", "b", "c", "d"].map((k) => p.get(k, get)));
  assert.equal(calls, 4);
  assert.equal(peak, 2);
  assert.equal(p.peek("a")?.uri, "data:image/png;base64,AAAA");
});

test("demo feed survives the wire", async (t) => {
  const c = demoClient((k) => new Uint8Array(k).fill(1));
  t.after(() => c.stop());
  c.start();
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(ok());
  };
  await until(() => c.getState().captains.length === fixtures().length + 1);
  c.open("desk", "juno");
  await until(() => c.getState().chat?.phase === "live");
  const chat = c.getState().chat!.chat!;
  assert.ok(chat.messages.every((m) => m.feed));
  assert.ok(layout(chat.messages, { busy: true, approvals: chat.approvals, choice: null }).housed.has("a1"));
  const run = latestRuns(chat.messages).get("cache")!;
  assert.match((await c.image(run.images[0])).uri, /^data:image\/png/);
  await c.stopWork();
  await until(() => latestRuns(c.getState().chat!.chat!.messages).get("trim")?.outcome === "stopped");
});
