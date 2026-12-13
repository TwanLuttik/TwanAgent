import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { botAvatar } from "../bot-avatar.ts";

describe("botAvatar", () => {
  it("draws the same mark for the same seed", () => {
    assert.deepEqual(botAvatar("bot-1"), botAvatar("bot-1"));
  });

  it("changes the mark when the seed changes", () => {
    assert.notDeepEqual(botAvatar("bot-1"), botAvatar("bot-2"));
  });

  it("always draws a face with eyes", () => {
    for (let n = 0; n < 48; n += 1) {
      const mark = botAvatar(`bot-${n}`);
      assert.equal(mark.cells.length, 7);
      assert.ok(mark.cells.every((row) => row.length === 7));
      assert.ok(mark.cells.some((row) => row.some((cell) => cell === 1)));
      assert.ok(mark.cells.some((row) => row.some((cell) => cell === 2)));
    }
  });
});
