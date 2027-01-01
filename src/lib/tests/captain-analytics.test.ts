import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyticsBuckets,
  chartSeries,
  checkTrend,
  isEmptyReport,
  needRows,
  runLength,
  trackingCover,
  type CaptainAnalytics,
  type CaptainRow,
} from "../captain-analytics.ts";

const none = { done: 0, failed: 0, stopped: 0, running: 0, median_ms: null, p90_ms: null };
const needs = { total: 0, reasons: {}, approvals: 0, allowed: 0, denied: 0, unanswered: 0, wait_ms: null };

function report(over: Partial<CaptainAnalytics> = {}): CaptainAnalytics {
  return {
    generated_at: 2000,
    tracking_since: 1500,
    known: 1,
    remote: 0,
    has_children: false,
    all_tokens: 0,
    captain_tokens: 0,
    member_tokens: 0,
    focus: null,
    buckets: [{ at: 1000, captain: 0, members: 0, by: {} }],
    captains: [],
    team: { members: 0, runs: 0, roles: [], jobs: 0, avg_passes: 0, spread: [0, 0, 0, 0], longest: [] },
    runs: none,
    turns: none,
    checks: { roles: [], tokens: 0, runs: 0, earlier: null, later: null, levels: [] },
    routines: { runs: 0, outcomes: {}, rows: [] },
    needs,
    ...over,
  };
}

const row = (id: string, tokens: number): CaptainRow => ({
  id, name: id, home: "", avatar: "", color: "", seed: 0, parent: "", children: 0,
  captain_tokens: tokens, member_tokens: 0, members: 0, runs: none,
});

describe("captain analytics", () => {
  it("builds the same bars as the usage overview", () => {
    const now = new Date(2026, 2, 10, 15, 30, 20).getTime();
    const hours = analyticsBuckets("24h", now);
    assert.equal(hours.length, 24);
    assert.equal(hours[0], now - 20_000 - 24 * 3_600_000);
    const days = analyticsBuckets(30, now);
    assert.equal(days.length, 30);
    assert.equal(days[29], new Date(2026, 2, 10).getTime());
    assert.ok(days.every((at, i) => new Date(at).getHours() === 0 && (i === 0 || at > days[i - 1]!)));
  });

  it("knows an empty report and partial coverage", () => {
    assert.equal(isEmptyReport(report()), true);
    assert.equal(isEmptyReport(report({ turns: { ...none, running: 1 } })), false);
    assert.equal(trackingCover(report()).partial, true);
    assert.equal(trackingCover(report({ tracking_since: 500 })).partial, false);
  });

  it("does not present untracked approvals as zero", () => {
    assert.deepEqual(needRows(needs, true).map((r) => [r.key, r.untracked]), [["question", false], ["approval", true]]);
    assert.equal(needRows(needs, false)[1]!.untracked, false);
    const some = needRows({ ...needs, approvals: 2, reasons: { limit: 1 } }, true);
    assert.deepEqual(some.map((r) => [r.key, r.value]), [["question", 0], ["limit", 1], ["approval", 2]]);
  });

  it("folds extra captains into one series", () => {
    const captains = Array.from({ length: 8 }, (_, i) => row(`c${i}`, 10));
    const by = Object.fromEntries(captains.map((c) => [c.id, 10]));
    const series = chartSeries(report({ captains, buckets: [{ at: 0, captain: 80, members: 0, by }] }), "captains");
    assert.equal(series.length, 6);
    assert.deepEqual([series[5]!.label, series[5]!.total, series[5]!.values[0]], ["3 others", 30, 30]);
    assert.deepEqual(chartSeries(report(), "split").map((s) => s.key), ["captain", "members"]);
  });

  it("formats lengths and trends", () => {
    assert.equal(runLength(null), "—");
    assert.equal(runLength(42_000), "42s");
    assert.equal(runLength(150_000), "2m 30s");
    assert.equal(runLength(25 * 60_000), "25m");
    assert.equal(runLength(95 * 60_000), "1h 35m");
    assert.equal(checkTrend(null, 0.2), null);
    assert.equal(checkTrend(0.4, 0.1)?.tone, "good");
    assert.equal(checkTrend(0.1, 0.4)?.tone, "bad");
    assert.equal(checkTrend(0.2, 0.21)?.tone, "flat");
  });
});
