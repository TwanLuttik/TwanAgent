import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assembleContextPanel, contextHistory, type ContextInspect } from "../context-panel.ts";
import {
  breakdownSummary,
  contextBreakdown,
  contextGrowth,
  contextStatus,
  growthBars,
  itemCount,
  itemView,
  largestItems,
  niceCeiling,
  partHint,
  sizeCeiling,
  wholePercent,
} from "../context-view.ts";

const INSPECT: ContextInspect = {
  parts: [
    { id: "tools", label: "Tool catalog", tokens: 3000 },
    { id: "system", label: "System", tokens: 1000 },
    { id: "thinking", label: "Thinking", tokens: 0 },
    {
      id: "files",
      label: "Files",
      tokens: 26_000,
      items: [
        { label: "read_file src/lib/app.ts", tokens: 20_000, count: 3 },
        { label: "9 more", tokens: 6000, count: 9 },
      ],
    },
    { id: "shell", label: "Shell", tokens: 60_000, items: [{ label: "npm test", tokens: 60_000, count: 1 }] },
    { id: "messages", label: "Messages", tokens: 10_000, items: [{ label: "Replies", tokens: 10_000, count: 4 }] },
  ],
  provider_prompt_tokens: 100_000,
  cache_read_tokens: 90_000,
  cache_creation_tokens: 0,
  context_window: 500_000,
  compact_at: 200_000,
  compact_for_price: true,
};

const panel = (patch: Partial<ContextInspect> = {}) =>
  assembleContextPanel({ inspect: { ...INSPECT, ...patch }, events: [], window: 500_000 });

describe("context view", () => {
  it("never rounds a partial share to nothing or everything", () => {
    assert.equal(wholePercent(0, 100), "0%");
    assert.equal(wholePercent(1, 1000), "<1%");
    assert.equal(wholePercent(999, 1000), "99%");
    assert.equal(wholePercent(100, 100), "100%");
  });

  it("ranks parts by size, drops empty ones, and folds setup into one row", () => {
    const view = contextBreakdown(panel());
    assert.deepEqual(view.rows.map((row) => row.id), ["shell", "files", "messages", "setup"]);
    assert.equal(view.rows[3].tokens, 4000);
    assert.deepEqual(view.setup.map((row) => row.id), ["tools", "system"]);
    assert.equal(view.fresh, false);
    assert.equal(breakdownSummary(view.rows), "Most of it is output from terminal commands.");
  });

  it("knows a chat without messages is fresh", () => {
    const view = contextBreakdown(panel({ parts: INSPECT.parts.slice(0, 3), provider_prompt_tokens: 0 }));
    assert.equal(view.fresh, true);
  });

  it("explains what happens next", () => {
    assert.equal(contextStatus(panel()).next, "About 100k tokens more until older messages are summarized to keep costs down.");
    assert.equal(contextStatus(panel({ provider_prompt_tokens: 180_000 })).label, "Summarizing soon");
    assert.match(contextStatus(panel({ provider_prompt_tokens: 250_000 })).next, /past 200k/);
    assert.match(contextStatus(panel({ compact_at: 0 })).next, /summarized automatically/);
    const full = contextStatus(panel({ provider_prompt_tokens: 490_000 }));
    assert.equal(full.tone, "high");
    assert.equal(full.offerNewChat, true);
    assert.equal(contextStatus(panel()).offerNewChat, false);
  });

  it("describes items in plain words", () => {
    const file = itemView("files", { label: "read_file src/lib/app.ts", tokens: 10, count: 3 });
    assert.deepEqual([file.title, file.detail, file.kind, file.times], ["app.ts", "src/lib", "Read", "3 times"]);
    const search = itemView("files", { label: "grep foo bar in src", tokens: 10, count: 1 });
    assert.deepEqual([search.title, search.detail, search.times], ["foo bar", "in src", ""]);
    assert.equal(itemView("files", { label: "git_status", tokens: 10, count: 1 }).title, "Git status");
    assert.equal(itemView("messages", { label: "Replies", tokens: 10, count: 4 }).title, "Agent replies");
    assert.equal(itemView("messages", { label: "web_search", tokens: 10, count: 1 }).title, "Web searches");
    const mcp = itemView("messages", { label: "mcp__tracker__list_issues", tokens: 10, count: 1 });
    assert.deepEqual([mcp.title, mcp.detail], ["list issues", "tracker"]);
    assert.equal(itemView("thinking", { label: "Turn 2", tokens: 10, count: 5 }).title, "While answering message 2");
    const image = itemView("images", { label: "shot.png · 1.2 MB", tokens: 10, count: 1 });
    assert.deepEqual([image.title, image.detail], ["shot.png", "1.2 MB"]);
  });

  it("counts folded items and keeps them out of the largest", () => {
    assert.equal(itemCount([{ label: "a", tokens: 1, count: 1 }, { label: "9 more", tokens: 1, count: 9 }]), 10);
    assert.deepEqual(largestItems(panel()).map((item) => item.title), ["npm test", "app.ts"]);
  });

  it("spells out the image count", () => {
    const row = { id: "images", label: "Images", tokens: 10, share: "1%", width: 1, items: [], detail: "11 · 2 MB" };
    assert.equal(partHint(row), "11 images in this chat (2 MB)");
    assert.equal(partHint({ ...row, detail: "1" }), "1 image in this chat");
  });

  it("measures growth without the first step or the rebound after a drop", () => {
    const points = contextHistory(
      [10_000, 12_000, 50_000, 52_000, 20_000, 30_000, 31_000, 32_000].map((total) => ({
        prompt_tokens: total,
        cache_read_tokens: total / 2,
      })),
    );
    const growth = contextGrowth(points, points.length);
    assert.equal(growth.steps[0].change, 0);
    assert.equal(growth.drops, 1);
    assert.equal(growth.biggest?.change, 38_000);
    assert.equal(growth.average, Math.round((2000 + 38_000 + 2000 + 1000) / 4));
    assert.equal(growth.cacheOverall, 0.5);
    assert.equal(contextGrowth(points, 0).cacheOverall, null);
  });

  it("groups steps into bars without losing any", () => {
    const { steps } = contextGrowth(contextHistory([1, 2, 3, 4, 5, 6, 7].map((n) => ({ prompt_tokens: n * 100 }))), 7);
    const bars = growthBars(steps, 3);
    assert.equal(bars.length, 3);
    assert.equal(bars[2].to, 6);
    assert.equal(bars.reduce((sum, bar) => sum + bar.added, 0), 600);
  });

  it("picks a readable top for the chart", () => {
    assert.equal(niceCeiling(1700), 2000);
    assert.equal(sizeCeiling(300_000, 500_000, 200_000), 500_000);
    assert.equal(sizeCeiling(10_000, 500_000, 200_000), 15_000);
    assert.ok(sizeCeiling(150_000, 500_000, 200_000) > 200_000);
  });
});
