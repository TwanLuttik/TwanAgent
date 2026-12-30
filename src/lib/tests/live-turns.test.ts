import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { keepSame, keepSameAs, sameData } from "../keep-same.ts";
import { sameListing, sameListings } from "../file-structure.ts";
import { liveTurns, sidebarTurns as pacedTurns, sameTurnShape, throttle, turnActivityNow, updateLiveTurns } from "../live-turns.ts";
import type { RunningTurn } from "../turn.ts";

const turn = (label: string, extra: Partial<RunningTurn> = {}): RunningTurn => ({
  activity: { kind: "tool", label },
  startedAt: 100,
  ...extra,
});

describe("live turns", () => {
  afterEach(() => updateLiveTurns({}));

  it("reports only changes beyond activity", () => {
    const started = updateLiveTurns({ a: turn("Thinking") });
    assert.ok(started);
    assert.equal(updateLiveTurns((prev) => ({ ...prev, a: turn("Reading a.ts") })), null);
    assert.deepEqual(turnActivityNow(started, "a"), { kind: "tool", label: "Reading a.ts" });
    assert.deepEqual(started.a.activity, { kind: "tool", label: "Thinking" });
    assert.ok(updateLiveTurns((prev) => ({ ...prev, a: turn("x", { todo: { done: 1, total: 3 } }) })));
    assert.ok(updateLiveTurns({}));
    // A view that has not caught up keeps the last label it held.
    assert.deepEqual(turnActivityNow(started, "a"), { kind: "tool", label: "Thinking" });
  });

  it("leaves sample maps alone", () => {
    updateLiveTurns({ a: turn("Live") });
    const sample = { a: turn("Sample") };
    assert.equal(liveTurns.owns(sample), false);
    assert.deepEqual(turnActivityNow(sample, "a"), { kind: "tool", label: "Sample" });
    assert.equal(turnActivityNow(undefined, "a"), undefined);
  });

  it("compares ids, clocks, and models", () => {
    assert.equal(sameTurnShape({ a: turn("1") }, { a: turn("2") }), true);
    assert.equal(sameTurnShape({ a: turn("1") }, { b: turn("1") }), false);
    assert.equal(sameTurnShape({ a: turn("1") }, { a: turn("1", { startedAt: 5 }) }), false);
    assert.equal(sameTurnShape({ a: turn("1") }, { a: turn("1", { model: "m" }) }), false);
  });

  it("publishes a burst of labels to the sidebar once", async () => {
    const started = updateLiveTurns({ a: turn("Thinking"), b: turn("Thinking") })!;
    assert.equal(pacedTurns.get(), started);
    let heard = 0;
    const stop = pacedTurns.subscribe(() => heard++);
    updateLiveTurns((prev) => ({ ...prev, a: turn("Read a.ts") }));
    updateLiveTurns((prev) => ({ ...prev, a: turn("Reading a.ts"), b: turn("Editing b.ts") }));
    assert.equal(heard, 0);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(heard, 1);
    assert.deepEqual(turnActivityNow(started, "a", true), { kind: "tool", label: "Reading a.ts" });
    updateLiveTurns((prev) => ({ ...prev, c: turn("New") }));
    assert.ok(pacedTurns.get().c);
    stop();
  });

  it("throttles with a leading and one trailing run", async () => {
    let runs = 0;
    const fire = throttle(40, () => runs++);
    fire();
    fire();
    fire();
    assert.equal(runs, 1);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(runs, 2);
  });
});

describe("keep same", () => {
  it("returns the held object for equal data", () => {
    const held = [{ path: "a", n: 1, nested: { x: null } }];
    assert.equal(keepSame(held, structuredClone(held)), held);
    assert.equal(keepSameAs(structuredClone(held))(held), held);
    const next = [{ path: "a", n: 2, nested: { x: null } }];
    assert.equal(keepSame(held, next), next);
  });

  it("tells shapes apart", () => {
    assert.equal(sameData({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(sameData({ a: 1 }, { b: null }), false);
    assert.equal(sameData({ a: undefined }, { b: 1 }), false);
    assert.equal(sameData([], {}), false);
    assert.equal(sameData(null, []), false);
  });

  it("ignores size and time in a listing", () => {
    const row = { name: "a", path: "a", kind: "file", size: 1 };
    assert.equal(sameListing([row], [{ ...row, size: 9 } as typeof row]), true);
    assert.equal(sameListing(undefined, [row]), false);
    assert.equal(sameListings({ "": [row] }, { "": [row], d: [] }), false);
    assert.equal(sameListings({ "": [row] }, { "": [{ ...row, name: "b" }] }), false);
  });
});
