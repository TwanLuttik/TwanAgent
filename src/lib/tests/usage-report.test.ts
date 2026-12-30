import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateUsageCost, usageMix, type UsageEvent } from "../usage.ts";
import { buildUsageReport, sortUsage } from "../usage-report.ts";

const HOUR = 60 * 60 * 1000;
const now = new Date(2026, 5, 15, 12, 30).getTime();
let next = 0;

function ev(hoursAgo: number, partial: Partial<UsageEvent> = {}): UsageEvent {
  next += 1;
  return {
    id: next,
    recorded_at: new Date(now - hoursAgo * HOUR).toISOString(),
    workspace_path: "/work/app",
    workspace_name: "app",
    conversation_id: `c${next}`,
    conversation_title: `Chat ${next}`,
    model: "grok-4.6",
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    ...partial,
  };
}

describe("buildUsageReport", () => {
  it("splits the same total across bars, providers, projects, and chats", () => {
    const events = [ev(23.9), ev(2, { model: "claude-opus-5-5", workspace_path: "/work/site", workspace_name: "site" }), ev(80)];
    for (const range of ["24h", 7, 30, 90] as const) {
      const report = buildUsageReport(events, { range, nowMs: now });
      assert.equal(report.buckets.length, range === "24h" ? 24 : range);
      assert.equal(report.tokens, usageMix(events, { range, nowMs: now }).total);
      assert.ok(Math.abs(report.usd - estimateUsageCost(events, { range, nowMs: now }).usd) < 1e-9);
      for (const rows of [report.buckets, report.providers, report.projects, report.chats]) {
        assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), report.tokens);
      }
    }
    assert.equal(buildUsageReport(events, { range: 7, nowMs: now, workspacePath: "/work/site" }).tokens, 1200);
  });

  it("keeps unpriced models and sorts by the chosen metric", () => {
    const report = buildUsageReport(
      [ev(1, { model: "mystery", total_tokens: 9000 }), ev(1, { model: "deepseek-v4-pro" }), ev(2, { source: "server:a" })],
      { range: 7, nowMs: now },
    );
    assert.deepEqual(sortUsage(report.providers, "usd").map((row) => row.provider), ["xai", "deepseek", "other"]);
    assert.equal(report.providers.find((row) => row.provider === "other")?.priced, false);
    assert.equal(report.providers.find((row) => row.provider === "xai")?.server, 1200);
    assert.ok(report.unpricedTokens > 0);
  });

  it("names a chat by its latest title and averages recorded turns", () => {
    const report = buildUsageReport(
      [
        ev(3, { conversation_id: "a", conversation_title: "Old", duration_ms: 1000 }),
        ev(2, { conversation_id: "a", conversation_title: "New", duration_ms: 3000, completion_tokens: 300 }),
        ev(1, { conversation_id: "b", conversation_title: "" }),
      ],
      { range: 30, nowMs: now },
    );
    assert.deepEqual(report.chats.map((chat) => chat.name).sort(), ["New", "Untitled chat"]);
    assert.equal(report.avgDurationMs, 2000);
  });
});
