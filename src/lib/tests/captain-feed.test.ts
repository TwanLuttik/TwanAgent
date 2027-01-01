import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChannelItem } from "../captain.ts";
import { CAPTAIN_AVATAR_COLORS, captainBubbleFill } from "../captain-avatar.ts";
import { feedSlots, feedTimeLabel, firstArrival } from "../captain-feed.ts";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute).toISOString();
const reply = (stamp?: string): ChannelItem => ({ kind: "captain", text: "Hi", options: [], at: stamp });

describe("captain feed", () => {
  it("finds posts that arrive at the end, not history loading in", () => {
    const post = (text: string): ChannelItem => ({ kind: "captain", text, options: [] });
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(post);
    assert.equal(firstArrival([], [a]), 0);
    assert.equal(firstArrival([a, b], [a, b, c, d]), 2);
    assert.equal(firstArrival([a], [post("a, saved"), b]), 1);
    assert.equal(firstArrival([a, b], [a, b]), -1);
    assert.equal(firstArrival([a, b], [a]), -1);
    assert.equal(firstArrival([c], [a, b, c]), -1);
    assert.equal(firstArrival([a], [a, b, c, d, e]), -1);
  });

  it("marks the first post and long pauses, and stacks one speaker in between", () => {
    const slots = feedSlots([reply(at(16, 9)), reply(at(16, 9, 5)), reply(at(16, 11)), { kind: "user", text: "Ok", at: at(16, 11, 1) }]);
    assert.deepEqual(slots, [
      { at: at(16, 9), joinsPrev: false, joinsNext: true },
      { at: "", joinsPrev: true, joinsNext: false },
      { at: at(16, 11), joinsPrev: false, joinsNext: false },
      { at: "", joinsPrev: false, joinsNext: false },
    ]);
  });

  it("marks a new day even after a short pause", () => {
    assert.equal(feedSlots([reply(at(16, 23, 55)), reply(at(17, 0, 5))])[1].at, at(17, 0, 5));
  });

  it("stacks posts that have no time", () => {
    const slots = feedSlots([reply(), reply()]);
    assert.equal(slots[0].at, "");
    assert.equal(slots[1].joinsPrev, true);
  });

  it("gives a changed teammate status its own heading", () => {
    const post = { kind: "teammate" as const, id: "a", name: "Scout", text: "x" };
    assert.equal(feedSlots([{ ...post, status: "working" }, { ...post, status: "done" }])[1].joinsPrev, false);
  });

  it("names the day", () => {
    const now = Date.parse(at(16, 12));
    assert.equal(feedTimeLabel(at(16, 9), now).day, "Today");
    assert.equal(feedTimeLabel(at(15, 9), now).day, "Yesterday");
    assert.equal(feedTimeLabel(at(13, 9), now).day, new Date(at(13, 9)).toLocaleDateString([], { weekday: "long" }));
    assert.match(feedTimeLabel(new Date(2025, 1, 3).toISOString(), now).day, /2025/);
    assert.deepEqual(feedTimeLabel(""), { day: "", time: "" });
  });

  it("keeps white text readable on every captain color", () => {
    for (const color of CAPTAIN_AVATAR_COLORS) {
      const [r, g, b] = captainBubbleFill(color).map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      const ratio = 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
      assert.ok(ratio >= 4.5, `${color.id} has contrast ${ratio}`);
    }
  });
});
