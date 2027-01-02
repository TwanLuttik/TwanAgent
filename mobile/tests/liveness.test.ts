import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/client/index.ts";
import { FakeGateway, memoryStore, random, until } from "./fake-gateway.ts";

const timing = { backoffMin: 20, backoffMax: 60, relayRetry: 60000, ping: 60000, watch: 20, stall: 60, pingTimeout: 150, stagger: 30, headStart: 80, transfer: 1500 };
const ws = (h: string) => `ws://${h}:8742/mobile/v1`;
const LAN = ws("192.168.1.20");
const TAIL = ws("100.100.1.10");
const snap = (extra = {}) => ({ captain: { id: "c1" }, messages: [], from: 0, reset: true, has_more: false, cursor: "k", ...extra });

/** A desktop reachable at made-up addresses. */
async function setup(t: { after(fn: () => unknown): void }, listed: string[], up: string[], others: p.Host[] = []) {
  const g = await new FakeGateway("d").listen();
  g.features = ["captains", "liveness"];
  g.others = others;
  const real = g.host.endpoints[0];
  const { creds, session } = await p.pair(g.link(), { random, name: "P", platform: "ios" });
  session.close();
  g.host = { ...g.host, endpoints: listed };
  creds.hosts[0].endpoints = listed;
  const reach = new Set(up);
  /** Each socket opened, which can be silenced alone. */
  const opened: { url: string; dead: boolean; closed: boolean }[] = [];
  const socket: p.SocketFactory = (url) => {
    if (!reach.has(url)) throw new Error("unreachable");
    const inner = p.defaultSocket(real);
    const me = { url, dead: false, closed: false };
    opened.push(me);
    const outer: p.SocketLike = {
      binaryType: "",
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (d) => void (me.dead || inner.send(d)),
      close: () => {
        me.closed = true;
        inner.close();
      },
    };
    inner.binaryType = "arraybuffer";
    inner.onopen = (e) => outer.onopen?.(e);
    inner.onmessage = (e) => void (me.dead || outer.onmessage?.(e));
    inner.onclose = (e) => outer.onclose?.(e);
    inner.onerror = (e) => outer.onerror?.(e);
    return outer;
  };
  const all: p.Manager[] = [];
  const make = (over: Partial<typeof timing> = {}) => {
    const m = new p.Manager({ creds, store: memoryStore(), random, socket, timing: { ...timing, ...over } });
    all.push(m);
    m.start();
    return m;
  };
  t.after(async () => {
    all.forEach((m) => m.stop());
    await g.stop();
  });
  return { g, reach, make, opened };
}
const route = (m: p.Manager) => m.getState().hosts[0].route?.url;

test("switching routes resubscribes relayed servers", async (t) => {
  const server = { ...new FakeGateway("s", "server").host, relay: true };
  const { g, reach, make } = await setup(t, [LAN, TAIL], [LAN], [server]);
  let caught = false;
  g.handler = ({ method, host }) => {
    if (method === "captains.list") return { captains: host ? [{ id: "c1", name: "c1" }] : [] };
    if (method === "captain.open") return snap();
    if (method === "member.open") return { member: { id: "m1", status: "done" }, messages: [], live: {} };
    if (method === "captain.send") {
      if (caught) return { queued: true };
      caught = true;
      return new Promise(() => {});
    }
  };
  const m = make();
  const st = () => m.getState();
  await until(() => route(m) === LAN && st().captains.length === 1);
  m.open("s", "c1");
  await until(() => st().chat?.phase === "live");
  m.openMember("m1");
  await until(() => st().member?.detail);

  const count = () => ["captains.list", "captain.open", "member.open"].map((x) => g.calls.filter((c) => c.method === x && c.host === "s").length);
  const switched = async (url: string, change: () => unknown, exact = true) => {
    const before = count();
    reach.add(url);
    await change();
    await until(() => route(m) === url);
    await until(() => g.follows.size === 1 && [...g.follows.values()][0].on.has("list:s"));
    await until(() => st().chat?.phase === "live" && count()[2] > before[2]);
    if (exact) assert.deepEqual(count(), before.map((n) => n + 1));
    g.pushFollowed("list:s", "captains.changed", { captains: [{ id: "c1", name: url }] }, "s");
    g.pushFollowed("open:s", "captain.live", { captain_id: "c1", live: { running: true, text: url } }, "s");
    await until(() => st().captains[0].captain.name === url && st().chat?.chat?.live.text === url);
  };

  await switched(TAIL, () => m.setPreferTailscale(true));

  // A send caught by the switch goes again on the new session.
  void m.send("hello");
  await until(() => caught);
  await switched(ws("100.100.1.11"), () => m.addAddress("d", "100.100.1.11"), false);
  await until(() => st().chat?.pending[0]?.state === "queued");
  const sends = g.calls.filter((c) => c.method === "captain.send");
  assert.equal(sends.length, 2);
  assert.equal(sends[0].params.client_id, sends[1].params.client_id);
  assert.notEqual(sends[0].conn, sends[1].conn);
});

const slow = (v: any) => (v.result?.big || v.result?.data ? 600 : 0);
const ref = (id: string): p.ImageRef => ({ id, name: id, width: 1, height: 1 });
const picture = { mime: "image/png", data: "AAAA", width: 1, height: 1 };

test("a slow transfer outlasts the liveness check", async (t) => {
  const { g, make, opened } = await setup(t, [TAIL], [TAIL]);
  g.handler = ({ method }) => (method === "captain.open" ? snap({ big: true }) : method === "captain.image" ? picture : {});
  const m = make({ ping: 200 });
  await until(() => m.getState().loaded);
  g.lag = slow;
  m.open("d", "c1");
  await until(() => opened.length === 2);
  // Coming back to the app mid-transfer doesn't cut it off either.
  m.resume();
  await until(() => m.getState().chat?.phase === "live");
  const [a, b] = await Promise.all([m.image(ref("i1"), true), m.image(ref("i2"), true)]);
  assert.ok(a.uri && b.uri);
  assert.equal(opened[0].closed, false);
  assert.equal(route(m), TAIL);
  await until(() => opened.slice(1).every((o) => o.closed));
});

test("dead connections are still noticed", async (t) => {
  const { g, reach, make, opened } = await setup(t, [LAN, TAIL], [LAN]);
  g.handler = ({ method }) => (method === "captain.open" ? snap() : {});
  const m = make({ ping: 100, transfer: 60000 });
  await until(() => m.getState().loaded);

  // Idle.
  opened[0].dead = true;
  await until(() => opened[0].closed, 1500);
  await until(() => route(m) === LAN);

  // The path died during a transfer and no other exists.
  opened.at(-1)!.dead = true;
  reach.clear();
  m.open("d", "c1");
  await until(() => m.getState().hosts[0].phase === "offline", 1500);

  // The path died during a transfer but another works.
  reach.add(LAN);
  m.resume();
  await until(() => m.getState().chat?.phase === "live");
  opened.at(-1)!.dead = true;
  reach.clear();
  reach.add(TAIL);
  m.image(ref("i1")).catch(() => {});
  m.networkChanged("cellular");
  await until(() => route(m) === TAIL && m.getState().chat?.phase === "live", 1500);
});

test("waiting for a transfer has a limit", async (t) => {
  const { g, make, opened } = await setup(t, [TAIL], [TAIL]);
  g.handler = ({ method }) => (method === "captain.open" ? snap() : {});
  const m = make({ transfer: 700 });
  await until(() => m.getState().loaded);
  opened[0].dead = true;
  const began = Date.now();
  m.open("d", "c1");
  await until(() => opened[0].closed);
  assert.ok(Date.now() - began >= 650);
  await until(() => m.getState().chat?.phase === "live");
});
