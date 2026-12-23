import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assembleContextPanel,
  contextHistory,
  formatCacheHit,
  formatContextHeadline,
  formatShare,
  scaleNote,
  scaleTokenCounts,
  type ContextInspect,
} from "../context-panel.ts";

const INSPECT: ContextInspect = {
  parts: [
    { id: "tools", label: "Tool catalog", tokens: 5500 },
    { id: "skills", label: "Skills", tokens: 1200 },
    { id: "system", label: "System", tokens: 545 },
    { id: "mcp", label: "MCP instructions", tokens: 48 },
    { id: "thinking", label: "Thinking", tokens: 32 },
    { id: "messages", label: "Messages", tokens: 23 },
  ],
  provider_prompt_tokens: 7400,
  cache_read_tokens: 4657,
  cache_creation_tokens: 0,
  context_window: 1_000_000,
};

describe("context panel", () => {
  it("formats shares the way the inspector does", () => {
    assert.equal(formatShare(32, 7400), "0.4%");
    assert.equal(formatShare(23, 7400), "0.3%");
    assert.equal(formatShare(48, 7400), "0.6%");
    assert.equal(formatShare(5500, 7400), "74%");
    assert.equal(formatShare(0, 7400), "0%");
    assert.equal(formatShare(79, 198_000), "<0.1%");
  });

  it("formats a cache hit to two decimals", () => {
    assert.equal(formatCacheHit(4657, 7400), "62.93%");
    assert.equal(formatCacheHit(0, 0), null);
  });

  it("describes tokenizer drift as a scale note", () => {
    assert.equal(
      scaleNote(1000, 900),
      "Breakdown scaled down 10% to match provider prompt total (cross-model tokenizer drift).",
    );
    assert.equal(scaleNote(1000, 1000), null);
    assert.equal(scaleNote(0, 900), null);
  });

  it("makes scaled parts add up to the provider total", () => {
    const scaled = scaleTokenCounts([5500, 1200, 545, 48, 32, 23], 7400);
    assert.equal(scaled.reduce((sum, value) => sum + value, 0), 7400);
  });

  it("builds the headline, session, setup, and history from one inspect", () => {
    const model = assembleContextPanel({
      inspect: INSPECT,
      events: [
        { prompt_tokens: 7300, completion_tokens: 20, total_tokens: 7320, cache_read_tokens: 4000 },
        { prompt_tokens: 7400, completion_tokens: 30, total_tokens: 7430, cache_read_tokens: 4657 },
      ],
      window: 1_000_000,
    });
    assert.equal(model.used, 7400);
    assert.equal(model.percent, 1);
    assert.equal(formatContextHeadline(model), "1% · 7.4k / 1M · Cache hit 62.93%");
    assert.equal(model.sessionTotal, model.session.reduce((sum, row) => sum + row.tokens, 0));
    assert.equal(model.setupTotal + model.sessionTotal, model.used);
    assert.equal(model.setup.map((row) => row.id).join(","), "tools,skills,system,mcp");
    assert.equal(model.session.map((row) => row.label).join(","), "Thinking,Messages");
    assert.equal(model.history.length, 2);
    assert.equal(model.history[0].added, 7300);
    assert.equal(model.history[1].total, 7400);
    assert.ok(model.scaleNote);
  });

  it("keeps the estimate when the provider has not reported a prompt", () => {
    const model = assembleContextPanel({
      inspect: { ...INSPECT, provider_prompt_tokens: 0, cache_read_tokens: 0 },
      events: [],
      window: 128_000,
    });
    assert.equal(model.used, 7348);
    assert.equal(model.scaleNote, null);
    assert.equal(model.cacheHit, "0.00%");
    assert.equal(model.history.length, 1);
    assert.equal(model.history[0].total, 7348);
  });

  it("drops a duplicate usage row from the chart", () => {
    const points = contextHistory([
      { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
      { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
      { prompt_tokens: 140, completion_tokens: 8, total_tokens: 148 },
    ]);
    assert.deepEqual(
      points.map((point) => point.total),
      [100, 140],
    );
    assert.equal(points[1].added, 40);
  });

  it("keeps file, image, and shell rows in the session", () => {
    const model = assembleContextPanel({
      inspect: {
        ...INSPECT,
        parts: [
          ...INSPECT.parts,
          { id: "files", label: "Files", tokens: 1000 },
          { id: "images", label: "Images", tokens: 400, detail: "2 · 1.2 MB" },
          { id: "shell", label: "Shell", tokens: 200 },
          { id: "code", label: "Code", tokens: 80 },
        ],
      },
      events: [],
      window: 1_000_000,
    });
    assert.deepEqual(
      model.session.map((row) => row.id),
      ["thinking", "files", "images", "code", "shell", "messages"],
    );
    assert.equal(model.session.find((row) => row.id === "images")?.detail, "2 · 1.2 MB");
    assert.ok(model.setup.every((row) => row.id !== "files"));
  });

  it("prefers the live usage over the stored provider total", () => {
    const model = assembleContextPanel({
      inspect: INSPECT,
      events: [],
      window: 1_000_000,
      live: { promptTokens: 8000, cacheReadTokens: 1000 },
    });
    assert.equal(model.used, 8000);
    assert.equal(model.cacheHit, "12.50%");
  });
});
