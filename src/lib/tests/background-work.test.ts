import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bumpFileRefresh, bumpTurnFileRefresh, subscribeCalmFileRefresh, subscribeFileRefresh } from "../file-structure.ts";
import { lazyModule, withModule } from "../lazy-module.ts";
import { samePorts } from "../same-ports.ts";
import { usageDeltasBetween, usageTotalSince, type UsageEvent } from "../usage.ts";
import { createUsageSync } from "../usage-sync.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("subscribeCalmFileRefresh", () => {
  function setup() {
    let now = 1000;
    let timer: { run: () => void; at: number } | null = null;
    let runs = 0;
    const stop = subscribeCalmFileRefresh(() => runs++, 5000, {
      now: () => now,
      set: (run, ms) => (timer = { run, at: now + ms }),
      clear: () => (timer = null),
    });
    const advance = (ms: number) => {
      now += ms;
      if (timer && timer.at <= now) timer.run();
    };
    return { stop, advance, runs: () => runs, waiting: () => timer !== null };
  }

  it("reloads at once, then once more for the rest of a burst", () => {
    const t = setup();
    bumpTurnFileRefresh();
    assert.equal(t.runs(), 1);
    for (let i = 0; i < 4; i++) {
      t.advance(1000);
      bumpTurnFileRefresh();
    }
    assert.equal(t.runs(), 1);
    t.advance(1000);
    assert.equal(t.runs(), 2);
    t.advance(10_000);
    assert.equal(t.runs(), 2);
    bumpTurnFileRefresh();
    assert.equal(t.runs(), 3);
    t.stop();
  });

  it("never delays a refresh the user asked for", () => {
    const t = setup();
    bumpTurnFileRefresh();
    bumpTurnFileRefresh();
    assert.ok(t.waiting());
    bumpFileRefresh();
    assert.equal(t.runs(), 2);
    assert.ok(!t.waiting());
    bumpFileRefresh();
    assert.equal(t.runs(), 3);
    t.stop();
  });

  it("drops a waiting reload when stopped and leaves plain listeners alone", () => {
    const t = setup();
    let plain = 0;
    const stopPlain = subscribeFileRefresh(() => plain++);
    bumpTurnFileRefresh();
    bumpTurnFileRefresh();
    t.stop();
    stopPlain();
    t.advance(10_000);
    assert.equal(plain, 2);
    assert.equal(t.runs(), 1);
  });
});

describe("createUsageSync", () => {
  it("asks for a reread only when rows arrived", async () => {
    const counts = [0, 3, 0];
    const sync = createUsageSync(async () => counts.shift() ?? 0);
    assert.equal(await sync.changedSince(sync.mark()), false);
    assert.equal(await sync.changedSince(sync.mark()), true);
    assert.equal(await sync.changedSince(sync.mark()), false);
  });

  it("counts rows an overlapping sync added", async () => {
    const first = deferred<number>();
    const replies = [first.promise, Promise.resolve(0)];
    const sync = createUsageSync(() => replies.shift()!);
    const early = sync.changedSince(sync.mark());
    const late = sync.changedSince(sync.mark());
    await settle();
    first.resolve(5);
    assert.equal(await early, true);
    assert.equal(await late, true);
  });

  it("does not reread after a failed sync", async () => {
    const sync = createUsageSync(() => Promise.reject(new Error("offline")));
    assert.equal(await sync.changedSince(sync.mark()), false);
  });
});

describe("lazyModule", () => {
  it("loads once and then starts synchronously", async () => {
    let loads = 0;
    const module = lazyModule(async () => ({ n: ++loads }));
    assert.equal(module.get(), null);
    const [a, b] = await Promise.all([module.load(), module.load()]);
    assert.equal(a, b);
    assert.equal(loads, 1);
    const seen: string[] = [];
    const stop = withModule(module, () => {
      seen.push("start");
      return () => seen.push("stop");
    });
    assert.deepEqual(seen, ["start"]);
    stop();
    assert.deepEqual(seen, ["start", "stop"]);
  });

  it("skips a start cancelled while loading and retries a failed load", async () => {
    let fail = true;
    const module = lazyModule(async () => {
      if (fail) throw new Error("nope");
      return { ok: true };
    });
    await assert.rejects(module.load());
    fail = false;
    let started = 0;
    withModule(module, () => void started++)();
    withModule(module, () => void started++);
    await settle();
    assert.equal(started, 1);
  });
});

it("samePorts notices any changed field", () => {
  const row = { port: 3000, pid: 4, name: "node", label: "dev", command_id: "c" };
  assert.ok(samePorts([], []));
  assert.ok(samePorts([row], [{ ...row }]));
  assert.ok(!samePorts([row], []));
  assert.ok(!samePorts([row], [{ ...row, label: "other" }]));
});

describe("usageDeltasBetween", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 5, 1, 12, 0, s)).toISOString();
  const ms = (s: number) => Date.parse(at(s));
  const ev = (id: number, s: number, prompt: number, path = "/a"): UsageEvent => ({
    id,
    recorded_at: at(s),
    workspace_path: path,
    workspace_name: path,
    conversation_id: path,
    conversation_title: "",
    model: "grok-4.7",
    prompt_tokens: prompt,
    completion_tokens: 0,
    total_tokens: prompt,
  });

  it("keeps both ends, history before the window, and the project filter", () => {
    const rows = [ev(3, 30, 160), ev(1, 10, 100), ev(2, 20, 130), ev(4, 20, 50, "/b")];
    assert.deepEqual(usageDeltasBetween(rows, ms(20), ms(30)).map((r) => [r.ev.id, r.delta.total]), [[2, 30], [4, 50], [3, 30]]);
    assert.deepEqual(usageDeltasBetween(rows, ms(0), ms(60), "/b").map((r) => r.ev.id), [4]);
    assert.deepEqual(usageDeltasBetween(rows, ms(40), ms(60)), []);
    assert.deepEqual(usageDeltasBetween(rows, ms(30), ms(20)), []);
  });

  it("sees rows appended to a list it already read", () => {
    const rows = [ev(1, 10, 100)];
    assert.equal(usageTotalSince(rows, 0, ms(60)), 100);
    rows.push(ev(2, 20, 150));
    assert.equal(usageTotalSince(rows, 0, ms(60)), 150);
  });
});
