import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { BackgroundEvent } from "../src/alerts/background.ts";
import type { Permission } from "../src/alerts/notifier.ts";
import { memoryDisk } from "../src/alerts/pipeline.ts";
import { ASK_AFTER, Runtime, targetOf, type AlertsPlatform, type Tap } from "../src/alerts/runtime.ts";
import type { CaptainClient, ClientAction, Credentials } from "../src/client/types.ts";
import { DEFAULT_PREFS, parseAppPrefs, PrefStore } from "../src/lib/prefs.ts";
import * as norm from "../src/protocol/normalize.ts";
import type { Captain } from "../src/protocol/types.ts";

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const creds = { identity: "i", device_id: "d" } as Credentials;

function rig(o: { away?: boolean; permission?: Permission; tap?: Tap } = {}) {
  const log: string[] = [];
  const timers: { ms: number; fn: () => void }[] = [];
  const w = { locked: false, creds: creds as Credentials | null, permission: o.permission ?? ("granted" as Permission), tap: o.tap ?? null, emit: (_: BackgroundEvent | "tap") => {}, list: (_: Captain[]) => {}, act: (_: ClientAction) => {}, revoke: () => {} };
  const disk = memoryDisk();
  const platform: AlertsPlatform = {
    center: {
      permission: async () => w.permission,
      request: async () => (log.push("ask"), (w.permission = "granted")),
      post: async (n) => void log.push(`post ${n.captainId}`),
      clear: async () => {},
      clearAll: async () => void log.push("clear all"),
    },
    host: { canWatch: true, arm: (a) => void log.push(`arm ${a.refresh}`), release: () => {}, refreshed: (ok) => void log.push(`refreshed ${ok}`), watch: async () => true, progress: () => {}, unwatch: () => {} },
    disk,
    listen: (fn) => (w.emit = fn),
    attach: async () => !!o.away,
    takeTap: () => {
      const t = w.tap;
      w.tap = null;
      return t;
    },
    setViewing: () => {},
    openSettings: () => {},
  };
  const make = (_c: Credentials, _s: unknown, revoke: () => void) => {
    w.revoke = revoke;
    let lists: ((l: any) => void)[] = [];
    w.list = (captains) => lists.forEach((fn) => fn({ hostId: "h", captains, fresh: true }));
    const state = { hosts: [], captains: [], chat: null };
    return {
      getState: () => state,
      subscribe: () => () => {},
      start: () => void log.push("start"),
      stop: () => void log.push("stop"),
      resume: () => void log.push("resume"),
      usage: { wipe: () => {} },
      feed: {
        onList: (fn: any) => (lists.push(fn), () => (lists = lists.filter((f) => f !== fn))),
        onAction: (fn: any) => ((w.act = fn), () => {}),
        setBackground: () => {},
        sync: async () => (log.push("sync"), true),
        suspend: () => void log.push("suspend"),
      },
    } as unknown as CaptainClient;
  };
  const prefs = new PrefStore(DEFAULT_PREFS, async () => null, parseAppPrefs, () => {});
  const rt = new Runtime({
    store: { load: async () => { if (w.locked) throw new Error("locked"); return w.creds; }, save: async () => {}, clear: async () => {} },
    prefs,
    make,
    forget: () => void log.push("forget"),
    platform,
    after: (ms, fn) => {
      const t = { ms, fn };
      timers.push(t);
      return { cancel: () => void timers.splice(timers.indexOf(t) >>> 0, timers.includes(t) ? 1 : 0) };
    },
  });
  const fire = async (ms: number) => {
    for (const t of timers.filter((t) => t.ms === ms)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
    await settle();
  };
  return { rt, w, log, disk, fire, prefs };
}

const cap = (news = "") => norm.captain({ id: "a", name: "A", status: "idle", news: { id: news, kind: "reply", text: "hi", at: Date.now() } });

test("a cold background launch catches up without UI", async () => {
  const r = rig({ away: true });
  void r.rt.boot();
  r.w.emit("refresh");
  await settle();
  assert.deepEqual(r.log, ["arm true", "sync"]);
  r.w.list([cap()]);
  r.w.list([cap("1")]);
  await r.fire(1500);
  assert.deepEqual(r.log.slice(2), ["post a", "suspend", "refreshed true"]);
  r.w.emit("foreground");
  await settle();
  assert.equal(r.log.at(-1), "start");
});

test("an unreadable keychain is not an unpaired phone", async () => {
  const r = rig({ away: true });
  r.w.locked = true;
  r.disk.write("kept");
  void r.rt.boot();
  r.w.emit("refresh");
  await settle();
  assert.equal(r.rt.get().k, "locked");
  assert.deepEqual(r.log, ["refreshed false"]);
  assert.equal(r.disk.text, "kept");
  r.w.locked = false;
  r.w.emit("foreground");
  await settle();
  assert.equal(r.rt.get().k, "live");
});

test("permission is asked after the first work started here", async () => {
  const r = rig({ permission: "undetermined" });
  await r.rt.boot();
  await r.fire(ASK_AFTER);
  assert.ok(!r.log.includes("ask"));
  r.w.act({ kind: "send", hostId: "h", captainId: "a", text: "go" });
  await r.fire(ASK_AFTER);
  assert.equal(r.rt.getAlerts().permission, "granted");
  assert.equal(r.log.at(-1), "arm true");
});

test("taps wait for navigation and revocation forgets", async () => {
  const tap = { hostId: "srv", captainId: "a", name: "A" };
  const r = rig({ tap });
  await r.rt.boot();
  const s = r.rt.get();
  assert.ok(s.k === "live");
  assert.deepEqual(r.rt.takeTap(s.client), tap);
  assert.equal(r.rt.takeTap(s.client), null);
  const t = targetOf(tap, [])!;
  assert.deepEqual([t.hostId, t.captain.id, t.captain.name], ["srv", "a", "A"]);
  assert.equal(targetOf({ ...tap, captainId: "" }, []), null);
  r.w.emit("tap");
  r.w.list([cap()]);
  r.w.revoke();
  await settle();
  assert.deepEqual(r.rt.get(), { k: "none", revoked: true });
  assert.equal(r.disk.text, null);
  assert.ok(r.log.includes("clear all"));
});

test("the config plugin follows the bundle id and patches once", () => {
  const p = createRequire(import.meta.url)("../plugins/with-captain-alerts.js");
  assert.deepEqual(p.patchPlist({ UIBackgroundModes: ["fetch"] }, "x.y.dev"), { BGTaskSchedulerPermittedIdentifiers: ["x.y.dev.refresh", "x.y.dev.watch.*"], UIBackgroundModes: ["fetch", "processing"] });
  const src = p.patchDelegate("  func f() {\n    reactNativeFactory = factory\n  }\n");
  assert.ok(src.includes("TwanAgentStartReactHost"));
  assert.equal(p.patchDelegate(src), src);
});
