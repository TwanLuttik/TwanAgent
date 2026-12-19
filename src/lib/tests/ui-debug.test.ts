import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sanitizeUiDebug, uiDebugVars } from "../ui-debug.ts";

describe("ui debug", () => {
  it("keeps the current type, radius, and spacing until a slider moves", () => {
    const vars = uiDebugVars({ text: 13, radius: 1, space: 1, colors: {} });
    assert.equal(vars.set["--ui-text"], "13px");
    assert.equal(vars.set["--ui-radius"], "1");
    assert.deepEqual(vars.remove, ["--spacing"]);
    assert.equal(vars.set["--color-canvas"], undefined);
  });

  it("scales spacing and keeps a color override", () => {
    const vars = uiDebugVars({
      text: 16,
      radius: 1.5,
      space: 1.25,
      colors: { canvas: "#112233", ink: "red" },
    });
    assert.equal(vars.set["--ui-text"], "16px");
    assert.equal(vars.set["--ui-radius"], "1.5");
    assert.equal(vars.set["--spacing"], "calc(0.25rem * 1.25)");
    assert.equal(vars.set["--color-canvas"], "#112233");
    assert.equal(vars.set["--color-ink"], undefined);
  });

  it("drops values outside the sliders", () => {
    const clean = sanitizeUiDebug({ text: 40, radius: -4, space: 9, colors: { line: "#abc", accent: "#AABBCC" } });
    assert.equal(clean.text, 18);
    assert.equal(clean.radius, 0);
    assert.equal(clean.space, 1.6);
    assert.equal(clean.colors.line, undefined);
    assert.equal(clean.colors.accent, "#aabbcc");
  });
});
