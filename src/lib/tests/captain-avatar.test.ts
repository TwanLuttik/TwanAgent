import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CAPTAIN_AVATAR_FRAMES, CAPTAIN_AVATAR_SIZE, captainAvatarColor, captainAvatarFrame, captainAvatarInk, newCaptainSeed } from "../captain-avatar.ts";

const size = CAPTAIN_AVATAR_SIZE;

describe("captain avatar", () => {
  it("draws the same sphere for every seed, always glistening", () => {
    const outline = (frame: Uint8Array) => Array.from(frame, (level) => (level ? 1 : 0));
    const shape = outline(captainAvatarFrame(0));
    for (let seed = 0; seed < 20; seed++) {
      const frame = captainAvatarFrame(seed);
      assert.equal(frame.length, size * size);
      assert.equal(frame[0], 0);
      assert.equal(frame[size * size - 1], 0);
      const mid = size / 2;
      assert.notEqual(frame[mid * size + mid], 0);
      assert.ok(frame.every((level) => level <= 5));
      assert.deepEqual(outline(frame), shape);
      for (let at = 0; at < CAPTAIN_AVATAR_FRAMES; at += 15) {
        assert.ok(captainAvatarFrame(seed, at).filter((level) => level === 5).length > 8, `seed ${seed} glistens at ${at}`);
      }
    }
  });

  it("moves and loops without a jump", () => {
    const first = captainAvatarFrame(3, 0);
    assert.ok(changed(first, captainAvatarFrame(3, 20)) > 0);
    assert.equal(captainAvatarFrame(3, CAPTAIN_AVATAR_FRAMES), first);
    const seam = changed(captainAvatarFrame(3, CAPTAIN_AVATAR_FRAMES - 1), first);
    assert.ok(seam < changed(first, captainAvatarFrame(3, 20)), `seam changed ${seam} pixels`);
  });

  it("gives a new seed a new glisten", () => {
    assert.ok(changed(captainAvatarFrame(1), captainAvatarFrame(4)) > 0);
    assert.equal(captainAvatarFrame(2), captainAvatarFrame(2));
    assert.equal(captainAvatarFrame(Number.NaN), captainAvatarFrame(0));
    assert.ok(Number.isInteger(newCaptainSeed()));
  });

  it("keeps a solid color flat and fades a gradient across the mark", () => {
    const blue = captainAvatarColor("blue");
    const dusk = captainAvatarColor("dusk");
    assert.deepEqual(captainAvatarInk(blue, 1, 8, 1), captainAvatarInk(blue, 16, 8, 1));
    assert.notDeepEqual(captainAvatarInk(dusk, 1, 2, 1), captainAvatarInk(dusk, 16, 16, 1));
    assert.equal(captainAvatarInk(blue, 1, 1, 0), null);
    assert.equal(captainAvatarColor("nope").id, "blue");
  });
});

function changed(left: Uint8Array, right: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) count++;
  return count;
}
