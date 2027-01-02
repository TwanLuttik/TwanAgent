import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/client/index.ts";
import { demoAccounts, demoHistory } from "../src/demo/usage.ts";
import { accountView, accountViews, forecast, headline, pacePerMs } from "../src/lib/forecast.ts";
import { entriesFor, follow } from "../src/lib/stack.ts";
import { axisMarks, barAt, chartCeiling, formatTokens, formatUsd, metricFor, mixParts, shareLabel, since } from "../src/lib/usage.ts";
import { usageAccounts, usageHistory } from "../src/protocol/usage.ts";
import { FakeGateway, memoryStore, random, until } from "./fake-gateway.ts";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const T0 = new Date(2026, 5, 10, 12).getTime();
const timing = { backoffMin: 20, backoffMax: 60, stagger: 10, headStart: 60 };
type T = { after(fn: () => unknown): void };

function rig(disk = p.memoryDisk(), deviceId = "dev") {
  const w = { now: T0, up: true, fail: "", offset: 60, calls: [] as string[], hold: null as Promise<void> | null };
  const answer = async <D>(name: string, refresh: boolean, data: D) => {
    w.calls.push(refresh ? `${name}!` : name);
    if (w.hold) await w.hold;
    if (w.fail) throw new p.RpcError("internal", w.fail);
    return data;
  };
  const make = () => new p.UsageCache({
    identity: "owner", deviceId, disk,
    now: () => w.now, offset: () => w.offset, reachable: () => w.up,
    fetch: { accounts: (r) => answer("accounts", r, demoAccounts(w.now)), history: (r) => answer("history", r, demoHistory(w.now)) },
  });
  return { w, disk, make, c: make() };
}

test("normalization tolerates odd input", () => {
  assert.equal(usageAccounts({}), null);
  assert.equal(usageHistory({ reports: "x" }), null);
  const a = usageAccounts({ fetched_at: 5, accounts: [{ id: "a", provider: "new", connected: true, credit_status: "weird", detail: null, windows: [{ id: "w", used_percent: 140 }] }, { id: "a" }, {}] })!;
  assert.deepEqual(a.accounts, [{ id: "a", provider: "other", name: "", connected: true, windows: [{ id: "w", label: "", used_percent: 100 }] }]);
  const h = usageHistory({ reports: [{ range: "7d", tokens: -3, buckets: [{ at: 2, by_provider: { foo: { tokens: 1 }, bar: { tokens: 2 } } }, { at: 1 }] }, { range: "24h" }, { range: "1y" }] })!;
  assert.deepEqual(h.reports.map((r) => r.range), ["24h", "7d"]);
  assert.equal(h.reports[1].tokens, 0);
  assert.equal(h.reports[1].buckets[1].by_provider.other?.tokens, 3);
  const demo = demoHistory(T0);
  assert.deepEqual(usageHistory(JSON.parse(JSON.stringify(demo))), demo);
  assert.deepEqual(usageAccounts(demoAccounts(T0)), demoAccounts(T0));
});

test("fresh data is reused, stale data refreshes behind the cache", async () => {
  const { w, c, make } = rig();
  await Promise.all([c.ensure(), c.ensure()]);
  assert.deepEqual(w.calls, ["accounts", "history"]);
  const again = make();
  assert.ok(again.getState().history.data, "restored at once");
  w.now += 4 * 60000;
  await again.ensure();
  assert.equal(w.calls.length, 2);
  w.now += 2 * 60000;
  let open = () => {};
  w.hold = new Promise((r) => (open = r));
  const job = again.ensure();
  assert.ok(again.getState().accounts.loading && again.getState().accounts.data);
  open();
  await job;
  assert.deepEqual(w.calls.slice(2), ["accounts"]);
  w.offset = 120;
  assert.equal(again.fresh("history"), false);
  w.offset = 60;
  w.now += 10 * 60000;
  assert.equal(again.fresh("history"), false);
});

test("forcing, failures, and being offline", async () => {
  const { w, c } = rig();
  await c.ensure();
  await Promise.all([c.refresh(["history"]), c.refresh(["history"])]);
  assert.deepEqual(w.calls.slice(2), ["history!"]);
  w.fail = "nope";
  await c.refresh(["history"]);
  assert.equal(c.getState().history.error, "nope");
  assert.ok(c.getState().history.data);
  w.now += 20 * 60000;
  await c.ensure(["history"]);
  const n = w.calls.length;
  await c.ensure(["history"]);
  assert.equal(w.calls.length, n, "no hammering after a failure");
  w.fail = "";
  w.up = false;
  c.reconnected();
  await c.ensure();
  assert.equal(w.calls.length, n);
  w.up = true;
  await c.ensure();
  assert.equal(c.getState().history.error, "");
  assert.equal(c.getState().history.savedAt, w.now);
});

test("the cache is scoped, versioned, and survives corruption", async () => {
  const { w, c, disk, make } = rig();
  c.learn("supported");
  await c.ensure();
  assert.equal(make().support, "supported");
  assert.equal(rig(disk, "other").c.getState().accounts.data, null);
  for (const [k, v] of disk.files) disk.files.set(k, k.includes("accounts") ? "{oops" : JSON.stringify({ ...JSON.parse(v), v: 99 }));
  const broken = make();
  assert.equal(broken.getState().accounts.data, null);
  assert.equal(broken.getState().history.data, null);
  assert.equal(broken.support, "unknown");

  let open = () => {};
  w.hold = new Promise((r) => (open = r));
  const job = broken.ensure();
  broken.wipe();
  open();
  await job;
  assert.equal(disk.files.size, 0, "a late answer doesn't come back");
  assert.equal(broken.getState().accounts.data, null);
});

async function desktop(t: T, features: string[]) {
  const g = await new FakeGateway("d").listen();
  g.features = features;
  g.handler = ({ method }) => (method === "usage.accounts" ? demoAccounts() : method === "usage.history" ? demoHistory() : { captains: [] });
  const { creds, session } = await p.pair(g.link(), { random, name: "P", platform: "ios" });
  session.close();
  const all: p.Manager[] = [];
  const disk = p.memoryDisk();
  const make = (more: Partial<p.ManagerOptions> = {}) => {
    const m = new p.Manager({ creds, store: memoryStore(), random, timing, usageDisk: disk, ...more });
    all.push(m);
    return m;
  };
  t.after(async () => {
    all.forEach((m) => m.stop());
    await g.stop();
  });
  return { g, creds, disk, make };
}
const online = (m: p.Manager) => until(() => m.getState().hosts[0].phase === "online");

test("the client asks the desktop directly and wipes usage on leaving", async (t) => {
  const { g, disk, make } = await desktop(t, ["captains", "usage"]);
  const m = make();
  assert.equal(m.getState().usageSupport, "unknown");
  m.start();
  await online(m);
  assert.equal(m.getState().usageSupport, "supported");
  await m.usage.ensure();
  await m.usageHistory(true, 90);
  const calls = g.calls.filter((c) => c.method.startsWith("usage."));
  assert.ok(calls.every((c) => c.host === undefined));
  assert.deepEqual(calls.find((c) => c.method === "usage.accounts")?.params, {});
  assert.deepEqual(calls[calls.length - 1].params, { refresh: true, utc_offset_minutes: 90 });
  m.stop();

  const later = make();
  assert.equal(later.getState().usageSupport, "supported", "remembered while offline");
  assert.ok(later.usage.getState().history.data);
  await assert.rejects(later.usageAccounts(), { code: "unavailable" });
  await later.leave();
  assert.equal(disk.files.size, 0);
});

test("revocation wipes usage, and old desktops aren't asked", async (t) => {
  const { g, disk, make } = await desktop(t, ["captains"]);
  const m = make();
  m.start();
  await online(m);
  assert.equal(m.getState().usageSupport, "unsupported");
  await assert.rejects(m.usageAccounts(), { code: "forbidden" });
  await m.usage.ensure();
  assert.ok(!g.calls.some((c) => c.method.startsWith("usage.")));
  m.stop();
  assert.ok(disk.files.size > 0);
  g.deny = { code: "revoked" };
  let gone = false;
  make({ onRevoked: () => (gone = true) }).start();
  await until(() => gone);
  assert.equal(disk.files.size, 0);
});

test("the dev port is tried first and keeps pinning", async (t) => {
  const { g, creds, make } = await desktop(t, ["captains"]);
  const real = g.host.endpoints[0];
  const LAN = "ws://192.168.1.20:8742/mobile/v1";
  const DEV = "ws://192.168.1.20:8743/mobile/v1";
  creds.hosts[0].endpoints = [LAN];
  g.host = { ...g.host, endpoints: [LAN] };
  const tried: string[] = [];
  const routes = new Map([[LAN, real]]);
  const socket: p.SocketFactory = (url) => {
    tried.push(url);
    const to = routes.get(url);
    if (!to) throw new Error("unreachable");
    return p.defaultSocket(to);
  };
  const plain = make({ socket });
  plain.start();
  await online(plain);
  assert.deepEqual(tried, [LAN]);
  plain.stop();

  const other = await new FakeGateway("x").listen();
  t.after(() => other.stop());
  routes.set(DEV, other.host.endpoints[0]);
  tried.length = 0;
  const guarded = make({ socket, altPort: 8743 });
  guarded.start();
  await online(guarded);
  assert.deepEqual(tried, [DEV, LAN]);
  assert.equal(guarded.getState().hosts[0].route?.url, LAN);
  assert.equal(other.firsts.length, 0);
  guarded.stop();

  routes.set(DEV, real);
  const dev = make({ socket, altPort: 8743 });
  dev.start();
  await online(dev);
  assert.equal(dev.getState().hosts[0].route?.url, DEV);
  assert.equal(p.onPort("ws://[fd7a::1]:8742/mobile/v1", 8743), "ws://[fd7a::1]:8743/mobile/v1");
  assert.equal(p.onPort("wss://example.com/mobile/v1", 8743), null);
});

test("forecasts follow the desktop's pace", () => {
  const w = { id: "w", label: "5h", used_percent: 50, resets_at: T0 + 3 * HOUR };
  assert.equal(pacePerMs(50, w.resets_at, 5 * HOUR, T0), 50 / (2 * HOUR));
  const l = forecast(w, T0);
  assert.equal(l.runsOut, T0 + 2 * HOUR);
  assert.equal(l.title, "Runs out in 2h");
  assert.equal(l.detail, "Resets in 3h");
  assert.equal(forecast(w, T0 + HOUR, T0).runsOut, T0 + 2 * HOUR, "an old reading keeps its pace");
  assert.equal(forecast(w, T0 + 2.5 * HOUR, T0).title, "Likely used up by now");
  const calm = forecast({ ...w, used_percent: 20 }, T0);
  assert.equal(calm.title, "~50% at reset");
  assert.equal(calm.warn, false);
  const gone = forecast(w, T0 + 4 * HOUR, T0);
  assert.ok(gone.reset && gone.used === 0 && gone.runsOut === null);
  assert.equal(forecast({ ...w, used_percent: 100 }, T0).title, "Limit reached");
  assert.equal(forecast({ id: "x", label: "Extra", used_percent: 10 }, T0).title, "No reset scheduled");

  const base = { id: "a", provider: "openai" as const, name: "OpenAI", connected: true, windows: [] };
  assert.equal(accountView({ ...base, credit_status: "exhausted" }, T0).title, "Used up");
  assert.equal(accountView({ ...base, credit_status: "api" }, T0).kind, "api");
  assert.equal(accountView({ ...base, balance_cents: 500 }, T0).note, "Credits left");
  assert.equal(accountView({ ...base, connected: false, windows: [w] }, T0).kind, "reconnect");
  const bare = accountView(base, T0);
  assert.deepEqual([bare.kind, bare.note, bare.warn], ["unknown", "Allowance not reported", false]);
  const none = accountView({ ...base, windows: [w], balance_cents: 0, balance_currency: "USD" }, T0);
  assert.deepEqual([none.kind, none.title, none.warn], ["plan", "", false]);
  assert.equal(accountView({ ...base, windows: [w], balance_cents: 500 }, T0).note, "Credits left");
  const views = accountViews([{ ...base, id: "b", connected: false }, { ...base, windows: [w, { ...w, id: "w2" }] }], T0);
  assert.equal(views[0].account.id, "a");
  assert.equal(headline(views, T0).count, 1);
});

test("history helpers", () => {
  assert.equal(formatUsd(1234.4), "$1,234");
  assert.equal(formatUsd(4.5), "$4.50");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(2.5e9), "2.5B");
  assert.equal(shareLabel(1, 4), "25%");
  assert.equal(chartCeiling(119000), 120000);
  assert.equal(chartCeiling(0.11), 0.12);
  assert.equal(barAt(99, 100, 10), 9);
  assert.equal(barAt(-5, 100, 10), 0);
  assert.equal(since(T0 - 5 * 60000, T0), "5 min ago");
  const week = demoHistory(T0).reports[1];
  assert.equal(metricFor(week, "usd"), "usd");
  assert.equal(metricFor({ ...week, usd: 0 }, "usd"), "tokens");
  assert.equal(axisMarks("7d", week.buckets, T0)[6], "Today");
  assert.notEqual(axisMarks("7d", week.buckets, T0 + 3 * DAY)[6], "Today");
  const mix = { input: 90, cached: 60, output: 10, saved_usd: 0 };
  assert.equal(mixParts({ ...week, mix }).total, 160);
});

test("the usage screen holds no chat", () => {
  const stack = entriesFor({ k: "usage", start: { tab: "limits" } });
  assert.deepEqual(stack.map((e) => e.name), ["List", "Usage"]);
  let closed = 0;
  follow({ close: () => void closed++ } as unknown as p.CaptainClient, stack[1]);
  assert.equal(closed, 1);
});
