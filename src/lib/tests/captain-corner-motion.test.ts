import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CORNER_WIDTH } from "../captain-corner.ts";
import { columnBox, CORNER_PANEL, CORNER_SWAP_MS, cornerWidth, glideFrom, rowWidth, settleGate, swapDue } from "../captain-corner-motion.ts";

describe("corner motion", () => {
  it("heads for the width of its shape, within the pane", () => {
    assert.equal(cornerWidth("bar", 201.2, 800), 202);
    assert.equal(cornerWidth("full", 100, 800), CORNER_WIDTH);
    assert.equal(cornerWidth("panel", 100, 800), CORNER_PANEL);
    assert.equal(cornerWidth("panel", 100, 300), 300);
  });

  it("measures a row from its parts", () => {
    assert.equal(rowWidth([100, 9, 40], 2, 8), 161);
    assert.equal(rowWidth([], 2, 8), 8);
  });

  it("holds still while a chat settles", () => {
    const gate = settleGate(0, 500);
    assert.equal(gate.open(100), false);
    assert.equal(gate.open(500), true);
    gate.hold(1000);
    assert.equal(gate.open(1200), false);
    gate.release();
    assert.equal(gate.open(1200), true);
  });

  it("keeps busy text calm", () => {
    assert.equal(swapDue("a", "b", -Infinity, 0), true);
    assert.equal(swapDue("a", "a", -Infinity, 0), false);
    assert.equal(swapDue("a", "b", 1000, 1500), false);
    assert.equal(swapDue("a", "b", 1000, 1000 + CORNER_SWAP_MS), true);
  });

  it("glides the feed from where it was", () => {
    const rest = columnBox(1200, null);
    assert.deepEqual(rest, { left: 240, width: 720 });
    assert.equal(glideFrom(rest, columnBox(1200, { left: 180, width: 720 })), 60);
    assert.equal(glideFrom({ left: 180, width: 720 }, rest), -60);
    assert.equal(glideFrom(rest, rest), 0);
  });
});
