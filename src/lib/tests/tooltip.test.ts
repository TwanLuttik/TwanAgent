import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { placeTip, tip, tipKeys } from "../tooltip.ts";

describe("tooltip", () => {
  it("splits shortcuts per platform", () => {
    assert.deepEqual(tipKeys("mod+shift+N", true), ["⇧", "⌘", "N"]);
    assert.deepEqual(tipKeys("mod+,", false), ["Ctrl", ","]);
    assert.deepEqual(tipKeys(undefined, true), []);
  });

  it("adds nothing without a label", () => {
    assert.deepEqual(tip(""), {});
    assert.equal(tip("Docs")["data-tip"], "Docs");
  });

  it("flips and stays inside the window", () => {
    const size = { width: 80, height: 24 };
    const bounds = { width: 800, height: 600 };
    assert.deepEqual(placeTip({ left: 400, top: 100, width: 20, height: 20 }, size, bounds, "top"), { left: 370, top: 68, side: "top" });
    assert.deepEqual(placeTip({ left: 0, top: 4, width: 20, height: 20 }, size, bounds, "top"), { left: 8, top: 32, side: "bottom" });
    assert.equal(placeTip({ left: 770, top: 100, width: 20, height: 20 }, size, bounds, "right").side, "left");
  });
});
