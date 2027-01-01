import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMachineScan, parseScan, SCAN_FRESH_MS, SCAN_KEEP_MS, SCAN_KEY, scannedAgo } from "../machine-scan.ts";
import { foundMachines, groupMachines, machineKind } from "../server-add.ts";
import type { AgentServer, LanHost } from "../tauri";

const host = (address: string, label = address, more: Partial<LanHost> = {}): LanHost => ({ host: address, port: 22, label, ...more });
const settle = () => new Promise((done) => setTimeout(done, 0));

function rig(store = new Map<string, string>()) {
  const clock = { now: 1_000_000 };
  const scans: { done: (rows: LanHost[]) => void; fail: (err: Error) => void }[] = [];
  const asked: string[][] = [];
  let emit: (row: LanHost) => void = () => undefined;
  const scan = createMachineScan({
    discover: () => new Promise((done, fail) => scans.push({ done, fail })),
    onFound: async (fn) => {
      emit = fn;
      return () => undefined;
    },
    recognize: async (rows) => {
      asked.push(rows.map((row) => row.host));
      return rows.map((row) => ({ ...row, server_id: "a" }));
    },
    storage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) },
    now: () => clock.now,
  });
  const hosts = () => scan.get().found.map((row) => row.host);
  return { scan, scans, asked, clock, store, hosts, emit: (row: LanHost) => emit(row) };
}

describe("machine scan cache", () => {
  it("joins a running scan and reuses a recent one", async () => {
    const t = rig();
    t.scan.ensure();
    t.scan.ensure();
    assert.equal(t.scans.length, 1);
    t.emit(host("10.0.0.2"));
    assert.deepEqual(t.hosts(), ["10.0.0.2"]);
    t.scans[0].done([host("10.0.0.2"), host("10.0.0.3")]);
    await settle();
    t.clock.now += SCAN_FRESH_MS - 1;
    t.scan.ensure();
    assert.equal(t.scans.length, 1);
    assert.deepEqual(t.hosts(), ["10.0.0.2", "10.0.0.3"]);
  });

  it("keeps old machines while a stale scan refreshes", async () => {
    const t = rig();
    t.scan.ensure();
    t.scans[0].done([host("10.0.0.2"), host("10.0.0.3")]);
    await settle();
    t.clock.now += SCAN_FRESH_MS + 1;
    t.scan.ensure();
    assert.equal(t.scan.get().scanning, true);
    t.emit(host("10.0.0.4"));
    assert.deepEqual(t.hosts(), ["10.0.0.2", "10.0.0.3", "10.0.0.4"]);
    t.scans[1].done([host("10.0.0.4")]);
    await settle();
    assert.deepEqual(t.hosts(), ["10.0.0.4"]);
  });

  it("survives a restart and a failed scan", async () => {
    const t = rig();
    t.scan.ensure();
    t.scans[0].done([host("10.0.0.2", "10.0.0.2", { subnet: "10.0.0.0/23" })]);
    await settle();
    const next = rig(t.store);
    assert.equal(next.scan.get().found[0].subnet, "10.0.0.0/23");
    next.scan.rescan();
    next.scans[0].fail(new Error("nope"));
    await settle();
    assert.deepEqual(next.hosts(), ["10.0.0.2"]);
    assert.equal(next.scan.get().scanning, false);
    assert.deepEqual(parseScan(t.store.get(SCAN_KEY) ?? null, t.clock.now + SCAN_KEEP_MS + 1).found, []);
    assert.deepEqual(parseScan("{oops", 5).found, []);
  });

  it("scans again after finding nothing", async () => {
    const t = rig();
    t.scan.ensure();
    t.scans[0].done([]);
    await settle();
    t.scan.ensure();
    assert.equal(t.scans.length, 2);
  });

  it("recognizes machines once per set of saved servers", async () => {
    const t = rig();
    t.scan.ensure();
    t.scan.match("a");
    assert.equal(t.asked.length, 0);
    t.scans[0].done([host("10.0.0.2")]);
    await settle();
    t.scan.match("a");
    t.scan.match("a");
    await settle();
    assert.equal(t.asked.length, 1);
    assert.equal(t.scan.get().recognized.length, 1);
    t.scan.match("a b");
    assert.equal(t.asked.length, 2);
    assert.equal(t.scan.get().recognized.length, 0);
  });

  it("says how old a scan is", () => {
    assert.equal(scannedAgo(0, 30_000), "just now");
    assert.equal(scannedAgo(0, 180_000), "3 min ago");
    assert.equal(scannedAgo(0, 7_200_000), "2 h ago");
  });
});

describe("machine groups", () => {
  const found = [
    host("example.com", "web"),
    host("192.168.5.9", "192.168.5.9", { subnet: "192.168.4.0/23" }),
    host("10.10.0.5"),
    host("10.9.0.1", "Gateway"),
    host("10.9.0.7"),
    host("dev@orb", "dev · OrbStack"),
    host("100.100.1.2", "pve", { os: "linux" }),
    host("nas.local", "nas"),
  ];

  it("separates Tailscale from each subnet", () => {
    const groups = groupMachines(foundMachines(found, [], [], null));
    assert.deepEqual(
      groups.map((group) => [group.range || group.title, group.rows.length]),
      [["Tailscale", 1], ["10.9.0.0/24", 2], ["10.10.0.0/24", 1], ["192.168.4.0/23", 1], ["Other local machines", 1], ["OrbStack", 1], ["Remote", 1]],
    );
  });

  it("puts a likely match for a moved server on top", () => {
    const box = { id: "box", name: "Box", host: "10.0.0.1", port: 22, user: "me" } as AgentServer;
    const rows = foundMachines(found, [box], [{ host: "10.10.0.5", port: 22, server_id: "box" }], box);
    assert.equal(groupMachines(rows, box)[0].id, "match");
  });

  it("only counts Tailscale's own range", () => {
    assert.equal(machineKind("100.64.0.1").place, "Tailscale");
    assert.equal(machineKind("100.20.0.1").place, "Remote");
  });
});
