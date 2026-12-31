import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tabRevealOffset } from "../tab-scroll.ts";

const view = { scrollLeft: 200, viewWidth: 400, contentWidth: 1200, width: 100, margin: 30 };

describe("tabRevealOffset", () => {
  it("leaves a visible tab alone", () => {
    assert.equal(tabRevealOffset({ ...view, start: 300 }), 200);
  });

  it("scrolls a hidden or clipped tab into view", () => {
    assert.equal(tabRevealOffset({ ...view, start: 700 }), 430);
    assert.equal(tabRevealOffset({ ...view, start: 550 }), 280);
    assert.equal(tabRevealOffset({ ...view, start: 150 }), 120);
  });

  it("stops at both ends", () => {
    assert.equal(tabRevealOffset({ ...view, start: 10 }), 0);
    assert.equal(tabRevealOffset({ ...view, start: 1090 }), 800);
    assert.equal(tabRevealOffset({ ...view, scrollLeft: 0, contentWidth: 300, start: 100 }), 0);
  });

  it("shows the start of a tab wider than the strip", () => {
    assert.equal(tabRevealOffset({ ...view, start: 500, width: 500 }), 500);
  });
});
