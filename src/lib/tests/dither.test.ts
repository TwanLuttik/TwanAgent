import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bayer, createDither, ditherField, ditherShades } from "../dither.ts";

describe("dither background", () => {
  it("uses every threshold of the Bayer matrix once", () => {
    const seen = new Set<number>();
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) seen.add(bayer(x, y));
    assert.equal(seen.size, 64);
    assert.ok([...seen].every((v) => v > 0 && v < 1));
    assert.equal(bayer(9, 10), bayer(1, 2));
  });

  it("stays in range and leaves the top of the frame empty", () => {
    for (const t of [0, 17, 390]) {
      for (let i = 0; i <= 20; i++) {
        for (let j = 0; j <= 20; j++) {
          const value = ditherField(i / 20, j / 20, 1.6, t);
          assert.ok(value >= 0 && value <= 1);
          if (j <= 4) assert.equal(value, 0);
        }
      }
    }
  });

  it("fades in toward the bottom", () => {
    const width = 201;
    const height = 150;
    const pixels = new Uint32Array(width * height);
    createDither(width, height)(pixels, ditherShades({ low: [0, 0, 255], high: [255, 255, 255], alpha: 0.5 }), 8);
    const lit = (from: number, to: number) => pixels.subarray(from * width, to * width).filter(Boolean).length;
    assert.equal(lit(0, 30), 0);
    assert.ok(lit(120, 150) > lit(45, 75));
  });
});
