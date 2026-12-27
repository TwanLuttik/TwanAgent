import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CAPTAIN_AVATAR_FRAMES, CAPTAIN_AVATAR_SIZE, captainAvatar, captainAvatarColor, captainAvatarFrames, captainAvatarInk } from "../captain-avatar.ts";

describe("captain avatar", () => {
  it("is a prebuilt loop of dithered circles", () => {
    assert.equal(captainAvatar.length, CAPTAIN_AVATAR_FRAMES);
    const size = CAPTAIN_AVATAR_SIZE;
    const first = captainAvatar[0];
    assert.equal(first.length, size * size);
    assert.equal(first[0], 0);
    assert.equal(first[size * size - 1], 0);
    const mid = Math.floor(size / 2);
    assert.notEqual(first[mid * size + mid], 0);
    let same = true;
    const later = captainAvatar[4];
    for (let i = 0; i < first.length; i++) {
      if (first[i] !== later[i]) same = false;
    }
    assert.equal(same, false);
  });

  it("gives each type its own picture, and a new seed a new variation", () => {
    const wave = captainAvatarFrames("wave", 1);
    const rings = captainAvatarFrames("rings", 1);
    const again = captainAvatarFrames("wave", 4);
    assert.equal(differs(wave[0], rings[0]), true);
    assert.equal(differs(wave[0], again[0]), true);
    assert.equal(captainAvatarFrames("crest", 2), captainAvatarFrames("crest", 2));
  });

  it("keeps a solid color flat and fades a gradient across the circle", () => {
    const blue = captainAvatarColor("blue");
    const dusk = captainAvatarColor("dusk");
    const left = captainAvatarInk(blue, 1, 8, 1);
    const right = captainAvatarInk(blue, 16, 8, 1);
    assert.deepEqual(left, right);
    const duskLeft = captainAvatarInk(dusk, 1, 2, 1);
    const duskRight = captainAvatarInk(dusk, 16, 16, 1);
    assert.notDeepEqual(duskLeft, duskRight);
    assert.equal(captainAvatarColor("nope").id, "blue");
  });
});

function differs(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return true;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return true;
  return false;
}
