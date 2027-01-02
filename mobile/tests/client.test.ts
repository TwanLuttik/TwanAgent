import assert from "node:assert/strict";
import { test } from "node:test";
import * as p from "../src/client/index.ts";
import * as norm from "../src/protocol/normalize.ts";
import { tintOf } from "../src/lib/tint.ts";
import { FakeGateway, identity, memoryStore, random, until } from "./fake-gateway.ts";

const timing = { backoffMin: 20, backoffMax: 60, relayRetry: 80, ping: 60000, memberPoll: 50 };
const msg = (id: string, text = id, role = "captain") => ({ id, role, author: "A", text, at: 1 });
const cap = (id: string, extra = {}) => norm.captain({ id, name: id, status: "idle", ...extra });
const snap = (extra = {}) => ({ captain: cap("c1"), messages: [msg("1"), msg("2")], from: 0, reset: true, has_more: true, cursor: "k1", live: {}, members: [], plan: null, approvals: [], choice: null, ...extra });
const pairWith = (g: FakeGateway) => p.pair(g.link(), { random, name: "Phone", platform: "ios" });

test("encoding and links", () => {
  for (let n = 0; n < 40; n++) {
    const b = random(n);
    assert.equal(p.b64(b), Buffer.from(b).toString("base64url"));
    assert.deepEqual(p.unb64(p.b64(b)), b);
  }
  assert.throws(() => p.unb64("ab+/"));
  assert.throws(() => p.agree(random(32), new Uint8Array(32)));
  assert.equal(p.endpointUrl("100.64.1.2"), "ws://100.64.1.2:8742/mobile/v1");
  assert.equal(p.endpointUrl("ws://[fd7a:115c:a1e0::1]:8742/mobile/v1"), "ws://[fd7a:115c:a1e0::1]:8742/mobile/v1");
  assert.equal(p.endpointUrl("file:///etc"), null);
  assert.ok(p.isTailscale("ws://100.100.1.1:8742/mobile/v1") && p.isTailscale("ws://box.example.ts.net:8742"));
  assert.ok(!p.isTailscale("ws://192.0.2.1:8742"));
  const g = new FakeGateway("d");
  g.host.endpoints = ["ws://192.0.2.1:8742/mobile/v1"];
  const link = `twanagent://pair?d=${p.b64(p.utf8(JSON.stringify(g.link())))}`;
  assert.equal(p.parsePairingLink(`  ${link}\n`).identity, identity);
  assert.throws(() => p.parsePairingLink(link, Date.now() + 120000), { code: "expired" });
  assert.throws(() => p.parsePairingLink("hello"), { code: "invalid" });
});

test("handshake checks", async (t) => {
  const g = await new FakeGateway("d").listen();
  t.after(() => g.stop());
  const { creds, session } = await p.pair({ ...g.link(), endpoints: ["ws://127.0.0.1:1/mobile/v1", ...g.host.endpoints] }, { random, name: "Phone", platform: "ios" });
  assert.deepEqual(await session.call("ping", {}), { at: 1 });
  const again = (o: Partial<p.ConnectOptions> = {}) => p.connect({ url: g.host.endpoints[0], identity, deviceSeed: p.unb64(creds.seed), random, auth: p.authFor(creds.hosts[0], creds), ...o });
  const pin = p.authFor(creds.hosts[0], creds);
  assert.equal(pin.hostKey, g.host.key);
  await assert.rejects(again({ auth: { ...pin, hostId: "other" } }), { kind: "wrong_host" });
  await assert.rejects(again({ auth: { ...pin, hostKind: "server" } }), { kind: "wrong_host" });
  await assert.rejects(again({ auth: { ...pin, hostKey: p.b64(p.publicKey(random(32))) } }), { kind: "untrusted" });
  await assert.rejects(again({ auth: { ...pin, hostKey: "" } }), { kind: "untrusted" });
  await assert.rejects(again({ identity: p.b64(p.publicKey(random(32))) }), { kind: "untrusted" });
  await assert.rejects(p.pair({ ...g.link(), secret: p.b64(random(32)) }, { random, name: "x", platform: "ios" }), { kind: "denied", code: "invalid", authenticated: true });
  g.handler = () => {
    throw new p.RpcError("conflict", "settled");
  };
  await assert.rejects(session.call("captain.stop", { captain_id: "c" }), { code: "conflict" });
  g.tamper = true;
  let closed = false;
  session.onClose(() => (closed = true));
  g.push("captains.changed", { captains: [] });
  await until(() => closed);
  g.tamper = false;
  g.host.kind = "server";
  await assert.rejects(pairWith(g), { kind: "wrong_host" });
});

test("only an authenticated revocation wipes credentials", async (t) => {
  const g = await new FakeGateway("d").listen();
  t.after(() => g.stop());
  const { creds, session } = await pairWith(g);
  session.close();
  const store = memoryStore();
  store.value = creds;
  let revoked = "";
  g.deny = { code: "revoked", plain: true };
  const m = new p.Manager({ creds, store, random, timing, onRevoked: (r) => (revoked = r) });
  t.after(() => m.stop());
  m.start();
  await until(() => m.getState().hosts[0].phase === "offline");
  assert.ok(store.value && !revoked);
  g.deny = { code: "revoked" };
  await until(() => revoked);
  assert.equal(store.value, null);
});

test("pairing links show every address and cap how many", () => {
  const g = new FakeGateway("d");
  const link = (endpoints: string[]) => `twanagent://pair?d=${p.b64(p.utf8(JSON.stringify({ ...g.link(), endpoints })))}`;
  const many = Array.from({ length: p.MAX_LINK_ENDPOINTS + 1 }, (_, i) => `ws://192.0.2.${i}:8742/mobile/v1`);
  assert.equal(p.parsePairingLink(link(many.slice(1))).endpoints.length, p.MAX_LINK_ENDPOINTS);
  assert.throws(() => p.parsePairingLink(link(many)), { code: "invalid" });
  assert.deepEqual(p.parsePairingLink(link(["192.0.2.1", "ws://192.0.2.1:8742/mobile/v1"])).endpoints, ["ws://192.0.2.1:8742/mobile/v1"]);
  const kinds = ["100.100.1.1", "192.168.1.2", "127.0.0.1", "203.0.113.9", "100.100.1.1.example.com", "[fd00::1]", "[2001:db8::1]", "010.0.0.1", "134744072"].map(p.endpointKind);
  assert.deepEqual(kinds, ["Tailscale", "Local network", "This device", "Internet", "Internet", "Local network", "Internet", "Internet", "Internet"]);
  assert.equal(p.endpointAddress("ws://[fd7a:115c:a1e0::1]:8742/mobile/v1"), "[fd7a:115c:a1e0::1]:8742");
  assert.equal(p.endpointAddress("wss://example.com/x"), "wss://example.com/x");
});

test("only the desktop decides hosts and revocation", async (t) => {
  const d = await new FakeGateway("d").listen();
  const s = await new FakeGateway("s", "server").listen();
  d.others = [s.host];
  s.others = [{ ...new FakeGateway("rogue", "server").host, endpoints: s.host.endpoints }];
  s.handler = (c) => (c.method === "captain.open" ? snap() : {});
  const { creds, session } = await pairWith(d);
  const store = memoryStore();
  store.value = creds;
  let revoked = "";
  const m = new p.Manager({ creds, store, random, timing, initial: session, onRevoked: (r) => (revoked = r) });
  t.after(async () => {
    m.stop();
    await d.stop();
    await s.stop();
  });
  m.start();
  const ids = () => m.getState().hosts.map((h) => h.host.id).join();
  const phase = () => m.getState().hosts.find((h) => h.host.id === "s")?.phase;
  await until(() => phase() === "online");
  s.push("hosts.changed", { hosts: [s.host, ...s.others] });
  assert.equal(ids(), "d,s");

  s.deny = { code: "revoked" };
  await s.stop();
  await s.listen();
  await until(() => m.getState().hosts[1].error?.includes("refused"));
  assert.ok(store.value && !revoked);
  assert.equal(ids(), "d,s");

  s.deny = null;
  await until(() => phase() === "online");
  m.open("s", "c1");
  await until(() => m.getState().chat?.phase === "live");
  d.push("hosts.changed", { hosts: [d.host] });
  await until(() => ids() === "d");
  assert.equal(m.getState().chat?.phase, "error");
  assert.deepEqual(store.value!.hosts.map((h) => h.id), ["d"]);
});

test("approvals that can't be shown whole can only be denied", async (t) => {
  const one = (extra: object) => norm.approvals([{ id: "a", who: "W", title: "T", detail: "ls -la\n\tpwd", at: 1, ...extra }])[0];
  assert.equal(one({}).desktop_only, undefined);
  assert.equal(one({ detail: "echo café 🚀" }).desktop_only, undefined);
  for (const extra of [{ desktop_only: true }, { desktop_only: "yes" }, { detail: "" }, { detail: 5 }, { detail: "x".repeat(4001) }, { detail: "ls\rrm" }, { detail: "a\u200bb" }, { detail: "\u{e0041}" }]) assert.equal(one(extra).desktop_only, true);
  assert.equal(one({ detail: "echo \u202e" }).detail, "echo <U+202E>");
  assert.equal(one({ title: "a\u202eb" }).title, "ab");

  const g = await new FakeGateway("d").listen();
  g.handler = ({ method }) => (method === "captain.open" ? snap({ approvals: [{ id: "a", detail: "x", desktop_only: true }] }) : {});
  const { creds, session } = await pairWith(g);
  const m = new p.Manager({ creds, store: memoryStore(), random, timing, initial: session });
  t.after(async () => {
    m.stop();
    await g.stop();
  });
  m.start();
  m.open("d", "c1");
  await until(() => m.getState().chat?.phase === "live");
  await assert.rejects(m.approve("a", true), { code: "forbidden" });
  assert.ok(!g.calls.some((c) => c.method === "captain.approve"));
  await m.approve("a", false);
  assert.equal(m.getState().chat?.chat?.approvals.length, 0);
});

test("sync, paging, reconnect with cursor", async (t) => {
  const g = await new FakeGateway("d").listen();
  g.handler = ({ method, params }) => {
    if (method === "captains.list") return { captains: [cap("c1")] };
    if (method === "captain.open") return params.cursor ? snap({ reset: false, from: 2, messages: [msg("4")], cursor: "k3" }) : snap();
    if (method === "captain.history") return { messages: [msg("0")], has_more: false };
    if (method === "captain.send") return { queued: false };
    if (method === "member.open") return { member: { id: "m1", status: "done" }, messages: [], live: {} };
  };
  const { creds, session } = await pairWith(g);
  const m = new p.Manager({ creds, store: memoryStore(), random, timing, initial: session });
  t.after(async () => {
    m.stop();
    await g.stop();
  });
  m.start();
  await until(() => m.getState().captains.length === 1);
  m.open("d", "c1");
  const ids = () => m.getState().chat?.chat?.messages.map((x) => x.id).join("");
  await until(() => ids() === "12");
  await m.loadOlder();
  assert.equal(ids(), "012");
  g.push("captain.update", { captain_id: "c1", messages: [msg("3")], from: 2, reset: false, cursor: "k2", future: 1 });
  g.push("captain.live", { captain_id: "c1", live: { running: true, text: "hi", tools: [] } });
  g.push("something.new", { captain_id: "c1" });
  await until(() => m.getState().chat?.chat?.live.running);
  assert.equal(ids(), "0123");
  await g.stop();
  await until(() => m.getState().chat?.phase === "stale");
  await m.send("hello");
  assert.equal(m.getState().chat?.pending[0].state, "failed");
  await g.listen();
  await until(() => ids() === "0124");
  assert.equal(g.calls.filter((c) => c.method === "captain.open").at(-1)!.params.cursor, "k2");
  await until(() => g.calls.some((c) => c.method === "captain.send"));
  g.push("captain.update", { captain_id: "c1", messages: [msg("5", "hello", "user")], from: 3, reset: false, cursor: "k4" });
  await until(() => m.getState().chat?.pending.length === 0);
  m.resume();
  await until(() => g.calls.some((c) => c.method === "captain.open" && c.params.cursor === "k4"));
  m.openMember("m1");
  await until(() => m.getState().member?.detail);
  assert.equal(await m.leave(), true);
});

test("falls back to relay and returns to direct", async (t) => {
  const d = await new FakeGateway("d").listen();
  const s = await new FakeGateway("s", "server").listen();
  await s.stop();
  d.others = [{ ...s.host, relay: true }];
  d.handler = (c) => (c.method === "captains.list" ? { captains: [cap(c.host ? "remote" : "local")] } : c.method === "captain.open" ? snap() : {});
  s.handler = (c) => (c.method === "captains.list" ? { captains: [cap("remote")] } : c.method === "captain.open" ? snap() : {});
  const { creds, session } = await pairWith(d);
  const m = new p.Manager({ creds, store: memoryStore(), random, timing, initial: session });
  t.after(async () => {
    m.stop();
    await d.stop();
    await s.stop();
  });
  m.start();
  const phase = () => m.getState().hosts.find((h) => h.host.id === "s")?.phase;
  await until(() => phase() === "relayed" && m.getState().captains.length === 2);
  m.open("s", "remote");
  await until(() => d.calls.some((c) => c.method === "captain.open" && c.host === "s"));
  await until(() => m.getState().chat?.phase === "live");
  d.push("captain.live", { captain_id: "remote", live: { running: true, text: "x" } }, "s");
  await until(() => m.getState().chat?.chat?.live.text === "x");
  await s.listen();
  await until(() => phase() === "online" && s.calls.some((c) => c.method === "captain.open"));
});

test("echoes settle when the host joins or rewrites them", () => {
  const state = (texts: string[]) => p.applySnapshot(null, norm.snapshot(snap({ messages: texts.map((t, i) => msg(String(i), t, "user")) })))!;
  const q = (text: string, state: p.PendingSend["state"] = "queued"): p.PendingSend => ({ client_id: text, text, at: 0, state });
  assert.deepEqual(p.settle([q("one"), q("two\n\nlines")], state([]), state(["one\n\ntwo\n\nlines"])), []);
  assert.deepEqual(p.settle([q("/home/x/a")], state([]), state(["~/a"])), []);
  assert.equal(p.settle([q("one")], state(["old"]), state(["old"])).length, 1);
  assert.equal(p.settle([q("one", "failed")], state([]), state(["other"])).length, 1);
  assert.equal(tintOf({ color: "#346bf1", color_id: "tide" }).color.id, "tide");
  assert.equal(tintOf({ color: "#346bf1", color_id: "unknown" }).color.id, "blue");
});

test("a refused send shows why and stopping releases queued ones", async (t) => {
  const g = await new FakeGateway("d").listen();
  let refuse = true;
  g.handler = ({ method }) => {
    if (method === "captains.list") return { captains: [cap("c1")] };
    if (method === "captain.open") return snap();
    if (method === "captain.send") {
      if (refuse) throw new p.RpcError("unavailable", "The captain could not start.");
      return { queued: true };
    }
  };
  const { creds, session } = await pairWith(g);
  const m = new p.Manager({ creds, store: memoryStore(), random, timing, initial: session });
  t.after(async () => {
    m.stop();
    await g.stop();
  });
  m.start();
  m.open("d", "c1");
  await until(() => m.getState().chat?.phase === "live");
  await m.send("hi");
  const echo = () => m.getState().chat!.pending[0];
  assert.equal(echo().error, "The captain could not start.");
  refuse = false;
  await m.retrySend(echo().client_id);
  assert.equal(echo().state, "queued");
  const id = echo().client_id;
  await m.stopWork();
  assert.equal(echo().error, p.DROPPED);
  await m.retrySend(id);
  assert.notEqual(echo().client_id, id);
});

test("dedupe and grouping", () => {
  const host = (id: string, kind: p.HostKind): p.Host => ({ id, name: id, kind, endpoints: [], relay: false, key: id });
  const refs = p.dedupeCaptains([
    { host: host("d", "desktop"), phase: "online", captains: [cap("a", { project: "X" }), cap("b", { project: "Y" }), cap("kid", { parent_id: "b", status: "needs_you" }), cap("gone", { parent_id: "b", child_phase: "closed" })] },
    { host: host("s", "server"), phase: "relayed", captains: [cap("a")] },
  ]);
  assert.equal(refs.length, 4);
  assert.equal(refs[0].hostId, "d");
  const groups = p.groupCaptains(refs);
  assert.deepEqual(groups.map((g) => g.title), ["Needs you", "X"]);
  assert.equal(groups[0].families[0].children.length, 1);
  assert.ok(p.backoff(50, 1000, 30000, 0.5) === 30000);
});
