import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  STORAGE_ACTIVE_GAP_MS,
  STORAGE_CHECK_EVERY_MS,
  STORAGE_MAX_AGE_MS,
  STORAGE_START_DELAY_MS,
  dueReason,
  lastActivity,
  startStorageSchedule,
} from "../storage-schedule.ts";

const at = 1_000_000_000_000;
const row = { at, bytes: 10 };

describe("storage schedule", () => {
  it("picks projects without a size, changed, active, or old", () => {
    const later = at + STORAGE_ACTIVE_GAP_MS;
    assert.equal(dueReason(undefined, { now: at }), "missing");
    assert.equal(dueReason({ ...row, stale: true }, { now: at }), "changed");
    assert.equal(dueReason({ ...row, at: 0 }, { now: at }), "changed");
    assert.equal(dueReason(row, { now: at, outdated: true }), "changed");
    assert.equal(dueReason(row, { now: later, activeAt: at + 1 }), "active");
    assert.equal(dueReason(row, { now: at + STORAGE_MAX_AGE_MS }), "old");
    assert.equal(dueReason(row, { now: at - 1 }), "old");
  });

  it("leaves idle and freshly measured projects alone", () => {
    assert.equal(dueReason(row, { now: at + STORAGE_CHECK_EVERY_MS, activeAt: at - 1 }), null);
    assert.equal(dueReason(row, { now: at + 60_000, activeAt: at + 1 }), null);
    assert.equal(dueReason({ at, bytes: null }, { now: at + 60_000 }), null);
    assert.equal(dueReason({ at, bytes: null }, { now: at + STORAGE_CHECK_EVERY_MS }), "missing");
  });

  it("reads the latest activity", () => {
    assert.equal(lastActivity(undefined), 0);
    assert.equal(lastActivity([{ updated_at: "2026-01-02T00:00:00Z" }, { updated_at: "nope" }, { updated_at: "2026-01-01T00:00:00Z" }]), Date.UTC(2026, 0, 2));
  });

  it("waits after launch and repeats until stopped", async () => {
    const timers: { run: () => void; ms: number }[] = [];
    let checks = 0;
    let stopped = () => false;
    const stop = startStorageSchedule(
      async (isStopped) => {
        checks++;
        stopped = isStopped;
        throw new Error("ignored");
      },
      { set: (run, ms) => timers.push({ run, ms }), clear: () => timers.pop() },
    );
    assert.equal(checks, 0);
    assert.equal(timers[0].ms, STORAGE_START_DELAY_MS);
    timers.shift()!.run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(checks, 1);
    assert.equal(timers[0].ms, STORAGE_CHECK_EVERY_MS);
    stop();
    assert.equal(timers.length, 0);
    assert.equal(stopped(), true);
  });
});
