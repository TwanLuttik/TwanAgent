import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GRID_FRAMES, gridCellAt, gridLoaderArt } from "../grid-loader.ts";

describe("grid loader", () => {
  it("keeps every cell inside the painted range", () => {
    for (let cell = 0; cell < 9; cell++) {
      for (let f = 0; f < GRID_FRAMES; f++) {
        const { opacity, scale } = gridCellAt(cell, f / GRID_FRAMES);
        assert.ok(opacity >= 0.17 && opacity <= 1);
        assert.ok(scale >= 0.71 && scale <= 1);
      }
    }
  });

  it("moves the light clockwise", () => {
    assert.ok(gridCellAt(0, 0.08).opacity > 0.99);
    assert.ok(gridCellAt(1, 0.08 + 1 / 9).opacity > 0.99);
    assert.ok(gridCellAt(1, 0.08).opacity < 0.2);
  });

  it("builds one strip per size", () => {
    assert.equal(gridLoaderArt(12), gridLoaderArt(12));
    assert.match(decodeURIComponent(gridLoaderArt(12).moving), new RegExp(`width="${12 * GRID_FRAMES}"`));
    assert.match(decodeURIComponent(gridLoaderArt(12).still), /width="12" height="12"/);
  });
});
