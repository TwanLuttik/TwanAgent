import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { centeredDockTop, composerDockSlides, SPLIT_COMPOSER_DOCK_CENTER } from "../composer-dock.ts";

describe("centeredDockTop", () => {
  it("centers the composer a third of the way down the column", () => {
    assert.equal(centeredDockTop(1000, 160), 260);
    assert.equal(centeredDockTop(1000, 160, SPLIT_COMPOSER_DOCK_CENTER), 340);
  });

  it("always lands on a whole pixel", () => {
    for (let column = 600; column < 700; column++) {
      for (const dock of [157, 158, 160.75]) {
        const top = centeredDockTop(column, dock);
        assert.ok(Number.isInteger(top));
        assert.ok(Math.abs(top - (column * 0.34 - dock / 2)) <= 0.5);
      }
    }
  });
});

describe("composerDockSlides", () => {
  const centered = { id: "a", centered: true };
  const docked = { id: "a", centered: false };

  it("slides down when the same chat gets its first message", () => {
    assert.equal(composerDockSlides(centered, docked), true);
  });

  it("jumps into place on mount, on another chat, and on the way back up", () => {
    assert.equal(composerDockSlides(null, docked), false);
    assert.equal(composerDockSlides(centered, { id: "b", centered: false }), false);
    assert.equal(composerDockSlides(docked, centered), false);
    assert.equal(composerDockSlides(docked, docked), false);
  });
});
