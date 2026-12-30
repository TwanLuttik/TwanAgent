import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captainActivityLabel } from "../captain.ts";
import { hostedStatusIsTool } from "../hosted.ts";
import { createStepClocks, MODEL_PHASES, turnStepKey } from "../turn-step.ts";

const tool = (label: string) => ({ kind: "tool" as const, label });

describe("turn step clock", () => {
  it("restarts on each new step and keeps running within one", () => {
    const clocks = createStepClocks();
    const note = (label: string | null, now: number) => {
      clocks.note({ a: { activity: label === null ? null : tool(label), startedAt: 1_000 } }, now);
      return clocks.get("a");
    };
    assert.equal(note(null, 1_000), 1_000);
    assert.equal(note(MODEL_PHASES.waiting, 1_200), 1_000);
    assert.equal(note(MODEL_PHASES.thinking, 3_000), 3_000);
    assert.equal(note("Running tests", 5_000), 5_000);
    assert.equal(note("Running tests — ok 1", 9_000), 5_000);
    assert.equal(note(MODEL_PHASES.waiting, 12_000), 12_000);
    clocks.note({}, 13_000);
    assert.equal(clocks.get("a"), 0);
  });

  it("starts over when a new turn replaces the old one", () => {
    const clocks = createStepClocks();
    clocks.note({ a: { activity: tool("Run"), startedAt: 1_000 } }, 1_000);
    clocks.note({ a: { activity: tool("Run"), startedAt: 4_000 } }, 4_050);
    assert.equal(clocks.get("a"), 4_000);
  });

  it("treats model phases as phases and not tools", () => {
    for (const label of Object.values(MODEL_PHASES)) {
      assert.equal(hostedStatusIsTool(label), false, label);
      assert.notEqual(captainActivityLabel("Ada", label), label);
    }
    assert.equal(hostedStatusIsTool("Writing a.rs"), true);
    assert.equal(turnStepKey(null), MODEL_PHASES.waiting);
  });
});
