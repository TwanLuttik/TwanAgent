import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/client/index.ts";
import { demoClient, demoPairing } from "../src/demo/backend.ts";
import { explainAddress } from "../src/lib/errors.ts";
import { FakeGateway, identity, memoryStore, random, until } from "./fake-gateway.ts";

const timing = { backoffMin: 20, backoffMax: 60, relayRetry: 60000, ping: 60000, watch: 20, stall: 60, pingTimeout: 150, stagger: 30, headStart: 80 };
const ws = (h: string) => `ws://${h}:8742/mobile/v1`;
const LAN = ws("192.168.1.20");
const TAIL = ws("100.100.1.10");

/** A socket that never answers. */
const blackhole = (): p.SocketLike => ({ binaryType: "", onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} });

/** Routes made-up addresses to a local gateway. */
function net(g: FakeGateway, up: string[]) {
  const real = g.host.endpoints[0];
  const n = { up: new Set(up), dialed: [] as string[], socket: ((url) => {
    n.dialed.push(url);
    return n.up.has(url) ? p.defaultSocket(real) : blackhole();
  }) as p.SocketFactory };
  return n;
}

test("typed addresses", () => {
  const ok = (s: string) => p.parseAddress(s);
  assert.deepEqual(ok(" 100.100.1.10 "), { url: TAIL, host: "100.100.1.10", port: 8742, kind: "Tailscale" });
  assert.equal(ok("100.100.1.10:9000").url, "ws://100.100.1.10:9000/mobile/v1");
  assert.equal(ok("fd7a:115c:a1e0::1").url, "ws://[fd7a:115c:a1e0::1]:8742/mobile/v1");
  assert.equal(ok("FD7A:115C:A1E0:0:0:0:0:1").host, "fd7a:115c:a1e0::1");
  assert.equal(ok("[fd7a:115c:a1e0::1]:9000").port, 9000);
  assert.equal(ok("Desk.Example.ts.net.").url, ws("desk.example.ts.net"));
  assert.equal(ok("my-desk").kind, "Tailscale");
  assert.equal(ok("192.168.1.20").kind, "Local network");
  assert.equal(ok("desk.local").kind, "Local network");
  assert.equal(ok(TAIL).url, TAIL);
  for (const s of ["8.8.8.8", "100.128.0.1", "example.com", "2001:db8::1", "ts.net.example.com"]) assert.throws(() => ok(s), { code: "public" }, s);
  for (const s of ["", "a b", "100.100.1", "010.0.0.1", "134744072", "100.100.1.1:0", "100.100.1.1:70000", "100.100.1.1:", "https://desk", "desk/other", "user@desk", "fd7a::1::2", "fd7a:1:2", "twanagent://pair?d=x"]) assert.throws(() => ok(s), { code: "invalid" }, s);
  assert.equal(p.shortAddress(TAIL), "100.100.1.10");
  assert.equal(p.shortAddress("ws://[fd7a:115c:a1e0::1]:8742/mobile/v1"), "fd7a:115c:a1e0::1");
  assert.equal(p.shortAddress("ws://10.0.0.1:9000/mobile/v1"), "10.0.0.1:9000");
});

test("racing addresses is quick and spends a pairing secret once", async (t) => {
  const g = await new FakeGateway("d").listen();
  t.after(() => g.stop());
  const n = net(g, [LAN, TAIL]);
  const dead = ws("10.0.0.9");
  const began = Date.now();
  const { session } = await p.pair({ ...g.link(), endpoints: [dead, LAN, TAIL] }, { random, name: "P", platform: "ios", socket: n.socket });
  assert.ok(Date.now() - began < 3000);
  session.close();
  assert.deepEqual(g.firsts, ["pair"]);

  // Losers that ignore the gate are closed, and no more than `width` run at once.
  let open = 0;
  let most = 0;
  const closed: string[] = [];
  const fake = (url: string) => ({ url, close: () => closed.push(url) }) as unknown as p.Session;
  const won = await p.dialAny([1, 2, 3, 4, 5].map((i) => ws(`10.0.0.${i}`)), (url) => {
    most = Math.max(most, ++open);
    return new Promise((r) => setTimeout(() => (open--, r(fake(url))), 40));
  }, { stagger: 1, width: 3 });
  await until(() => closed.length === 2);
  assert.equal(most, 3);
  assert.ok(!closed.includes(won.url));

  // A failure after the secret went out isn't retried elsewhere.
  let tries = 0;
  const spent = Object.assign(new p.ConnectError("unreachable", "x"), { spent: true });
  await assert.rejects(p.dialAny([LAN, TAIL], async () => (tries++, Promise.reject(spent)), { once: true }));
  assert.equal(tries, 1);
});

test("pairing by address", async (t) => {
  const g = await new FakeGateway("d").listen();
  t.after(() => g.stop());
  const at = `127.0.0.1:${g.port}`;
  const start = () => {
    const seen: { code?: string; approved?: boolean } = {};
    g.join = null;
    const j = p.pairByAddress(at, { random, name: "P", platform: "ios", onCode: (a) => (seen.code = a.code), onApproved: () => (seen.approved = true) });
    j.done.catch(() => {});
    return { j, seen };
  };

  let { j, seen } = start();
  await until(() => g.join);
  assert.equal(seen.code, g.join!.code);
  g.join!.approve();
  await until(() => seen.approved);
  j.confirm();
  const { creds, session } = await j.done;
  assert.equal(creds.identity, identity);
  assert.equal(creds.hosts[0].key, g.host.key);
  session.close();

  ({ j } = start());
  await until(() => g.join);
  j.confirm();
  await until(() => g.join!.confirmed);
  g.join!.decline();
  await assert.rejects(j.done, { code: "declined" });

  ({ j } = start());
  await until(() => g.join);
  j.cancel();
  await assert.rejects(j.done, { kind: "cancelled" });
  await until(() => g.join!.cancelled);

  g.rogue = "early";
  await assert.rejects(start().j.done, { kind: "untrusted" });
  g.rogue = "identity";
  await assert.rejects(start().j.done, { kind: "untrusted" });
  g.rogue = null;
  g.host.kind = "server";
  await assert.rejects(start().j.done, { kind: "wrong_host" });
});

async function setup(t: { after(fn: () => unknown): void }, listed: string[], up: string[]) {
  const g = await new FakeGateway("d").listen();
  g.features = ["captains", "liveness"];
  const real = g.host.endpoints;
  const n = net(g, up);
  g.host = { ...g.host, endpoints: listed };
  const { creds, session } = await p.pair({ ...g.link(), endpoints: real }, { random, name: "P", platform: "ios" });
  session.close();
  creds.hosts[0].endpoints = listed;
  const store = memoryStore();
  store.value = creds;
  const all: p.Manager[] = [];
  const make = (c = store.value!) => {
    const m = new p.Manager({ creds: c, store, random, timing, socket: n.socket });
    all.push(m);
    m.start();
    return m;
  };
  t.after(async () => {
    all.forEach((m) => m.stop());
    await g.stop();
  });
  return { g, n, store, make };
}
const view = (m: p.CaptainClient) => m.getState().hosts[0];

test("manual addresses and preference persist and keep the pin", async (t) => {
  const { g, n, store, make } = await setup(t, [LAN], [LAN, TAIL]);
  const m = make();
  await until(() => view(m).route?.network === "Local network");
  assert.equal(view(m).route!.address, "192.168.1.20");
  await assert.rejects(m.addAddress("d", "8.8.8.8"), { code: "public" });
  await assert.rejects(m.addAddress("d", "192.168.1.20"), { code: "invalid" });
  await m.addAddress("d", "100.100.1.10");
  await until(() => view(m).route?.url === TAIL);
  m.setPreferTailscale(true);
  g.push("hosts.changed", { hosts: [g.host] });
  await until(() => store.value!.prefer_tailscale);
  assert.deepEqual(store.value!.manual, { d: { key: g.host.key, endpoints: [TAIL] } });
  assert.deepEqual(store.value!.hosts[0].endpoints, [LAN]);
  m.stop();

  n.dialed = [];
  const again = make(JSON.parse(JSON.stringify(store.value)));
  assert.ok(again.getState().preferTailscale);
  await until(() => view(again).route?.url === TAIL);
  assert.equal(n.dialed[0], TAIL);
  again.removeAddress("d", TAIL);
  await until(() => view(again).route?.url === LAN);
  assert.equal(store.value!.manual, undefined);

  // Another host answering at a manual address is refused.
  const other = await new FakeGateway("x").listen();
  t.after(() => other.stop());
  const inner = n.socket;
  again.stop();
  const m3 = new p.Manager({ creds: store.value!, store, random, timing, socket: (u) => (u === TAIL ? p.defaultSocket(other.host.endpoints[0]) : inner(u)) });
  t.after(() => m3.stop());
  m3.start();
  await until(() => view(m3).route?.url === LAN);
  await m3.addAddress("d", "100.100.1.10");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(view(m3).route!.url, LAN);
  assert.deepEqual(other.firsts, []);
});

test("a Tailscale address learned later is kept and used", async (t) => {
  const { g, n, store, make } = await setup(t, [LAN], [LAN]);
  const m = make();
  await until(() => view(m).route?.url === LAN);
  g.host.endpoints = [TAIL, LAN];
  g.push("hosts.changed", { hosts: [g.host] });
  await until(() => store.value!.hosts[0].endpoints.includes(TAIL));

  // Leaving Wi-Fi: the old socket goes silent and the network change is reported.
  n.up = new Set([TAIL]);
  g.mute = true;
  m.networkChanged("cellular");
  setTimeout(() => (g.mute = false), 120);
  await until(() => view(m).route?.url === TAIL);

  // Tailscale going away on the desktop doesn't forget the address.
  g.push("hosts.changed", { hosts: [{ ...g.host, endpoints: [LAN] }] });
  await until(() => view(m).host.endpoints[0] === LAN);
  assert.ok(view(m).host.endpoints.includes(TAIL));
});

test("a stalled request exposes a dead socket", async (t) => {
  const { g, n, make } = await setup(t, [TAIL], [TAIL]);
  g.handler = ({ method }) => (method === "captain.open" ? { captain: { id: "c1" }, messages: [], reset: true, cursor: "k" } : {});
  const m = make();
  await until(() => m.getState().loaded);
  m.open("d", "c1");
  await until(() => g.calls.some((c) => c.method === "captain.seen"));
  g.mute = true;
  n.up.clear();
  // A small request. Large ones are covered in liveness.test.ts.
  m.stopWork().catch(() => {});
  await until(() => view(m).phase === "offline", 2000);
});

test("clear errors when Tailscale looks off", async () => {
  const e = new p.ConnectError("timeout", "x");
  assert.match(explainAddress(e, TAIL).title, /Tailscale/);
  assert.match(explainAddress(e, TAIL, false, "none").title, /offline/);
  assert.match(explainAddress(new p.ConnectError("denied", "x", "expired", true), TAIL).text, /Pair a phone/);
  assert.match(p.unreachableText(e, [TAIL]), /Tailscale may be off/);
  assert.match(p.unreachableText(e, [LAN], "cellular"), /same Wi-Fi/);
  assert.deepEqual(p.dialOrder([LAN, TAIL], [], LAN, true), { urls: [TAIL, LAN], head: 1 });
  assert.deepEqual(p.dialOrder([TAIL, LAN], [], LAN, false), { urls: [LAN, TAIL], head: 0 });
});

test("the demo supports addresses", async (t) => {
  const c = demoClient(random);
  t.after(() => c.stop());
  c.start();
  await until(() => view(c).route?.network === "Local network");
  c.setPreferTailscale(true);
  await until(() => view(c).route?.network === "Tailscale");
  await c.addAddress("desk", "studio.example.ts.net");
  await until(() => view(c).route?.manual);
  c.removeAddress("desk", view(c).route!.url);
  c.networkChanged("wifi");
  await until(() => view(c).route?.network === "Tailscale");
  const j = demoPairing("100.100.1.10", { onCode() {}, onDone() {} });
  j.cancel();
  await assert.rejects(j.done, { kind: "cancelled" });
});
