import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { presenceRows } from "../captain-corner-motion.ts";
import { FEED_FIRST_PX, feedStart, guessedFeedHeight, openingStart, quotedRow, WHOLE_FEED, windowFrom, windowStart } from "../captain-feed-window.ts";
import type { FeedItem } from "../captain-timeline.ts";
import { transcriptShell } from "../captain.ts";
import { formatDay, formatFullStamp, formatWeekday } from "../relative-time.ts";

const post = (i: number, text = `Reply ${i}. ${"word ".repeat(60)}`): FeedItem => ({ kind: "captain", key: `c:${i}`, row: i, last: i, text, ask: null, failed: false });
const feed = (n: number) => Array.from({ length: n }, (_, i) => post(i));

describe("feed window", () => {
  it("mounts a short feed whole", () => {
    assert.equal(openingStart([], null), 0);
    assert.equal(openingStart(feed(6), null), 0);
  });

  it("mounts enough of a long feed to fill the view", () => {
    const items = feed(300);
    const start = openingStart(items, null);
    assert.ok(start > 200);
    assert.ok(items.slice(start).reduce((n, item) => n + guessedFeedHeight(item), 0) >= FEED_FIRST_PX);
  });

  it("takes the last few rows along", () => {
    const items = feed(20);
    assert.equal(feedStart(items, 20, guessedFeedHeight(items[0]) * 17.5), 0);
    assert.equal(feedStart(items, 20, Infinity), 0);
  });

  it("keeps its top when rows arrive or older history loads", () => {
    const items = feed(100);
    const held = windowFrom(items, 80);
    assert.equal(windowStart([...items, post(100), post(101)], held), 80);
    assert.equal(windowStart([post(-1), ...items], held), 81);
    assert.equal(windowStart(items.map((item) => ({ ...item, key: `x${item.key}` })), held), 80);
    assert.equal(windowStart(items, WHOLE_FEED), 0);
  });

  it("opens above the place the reader left", () => {
    const items = feed(300);
    assert.ok(openingStart(items, { prompt: "c:100", fromEnd: 199 }) < 100);
    assert.ok(openingStart(items, { prompt: "gone", fromEnd: 199 }) < 100);
    assert.equal(openingStart(items, { prompt: "c:299", fromEnd: 0 }), openingStart(items, null));
  });

  it("finds the row a quote came from", () => {
    const items = [post(0, "The **ledger** is fixed."), post(1, "Other news"), post(2, "The ledger is fixed.")];
    assert.equal(quotedRow(items, 2, "The ledger is fixed."), 0);
    assert.equal(quotedRow(items, 2, "Nothing like it"), -1);
  });
});

describe("presenceRows", () => {
  const rows = (...keys: string[]) => keys.map((key) => ({ key, node: key }));
  const show = (list: ReturnType<typeof presenceRows<string>>) => list.map((r) => `${r.key}${r.leaving ? "-" : r.enters ? "+" : ""}`).join(" ");

  it("lands the first rows in place and eases later ones in", () => {
    const first = presenceRows(null, rows("a", "b"), true);
    assert.equal(show(first), "a b");
    assert.equal(show(presenceRows(first, rows("a", "b", "c"), true)), "a b c+");
  });

  it("keeps leaving rows where they were", () => {
    const first = presenceRows(null, rows("a", "b", "c"), true);
    assert.equal(show(presenceRows(first, rows("a", "c"), true)), "a b- c");
    assert.equal(show(presenceRows(first, rows("c"), true)), "a- b- c");
    assert.equal(show(presenceRows(first, rows("d"), true)), "a- b- c- d+");
    assert.equal(show(presenceRows(first, rows("c"), false)), "c");
    assert.equal(show(presenceRows(presenceRows(first, rows("a"), true), rows("a", "b"), true)), "a b c-");
  });
});

describe("cheaper helpers", () => {
  it("formats dates like the built-in calls", () => {
    const d = new Date(2026, 2, 11, 14, 5, 9);
    assert.equal(formatFullStamp(d.toISOString()), d.toLocaleString());
    assert.equal(formatFullStamp("nope"), "Invalid Date");
    assert.equal(formatWeekday(d), d.toLocaleDateString([], { weekday: "long" }));
    assert.equal(formatWeekday(d, true), d.toLocaleDateString([], { weekday: "narrow" }));
    assert.equal(formatDay(d), d.toLocaleDateString([], { month: "short", day: "numeric" }));
    assert.equal(formatDay(d, true), d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }));
  });

  it("finds a waiting command of this captain's team", () => {
    const wait = { chatId: "m1", command: "npm test" };
    assert.equal(transcriptShell([], [], [], "c"), null);
    assert.equal(transcriptShell([], [wait], [{ id: "m1", parent_id: "c" }], "c"), wait);
    assert.equal(transcriptShell([], [wait], [{ id: "m1", parent_id: "other" }], "c"), null);
  });
});
