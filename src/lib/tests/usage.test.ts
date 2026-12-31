import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildUsageGrid,
  buildUsageSnapshot,
  buildUsageTrend,
  chartCeiling,
  sumTrendRange,
  dayKey,
  trendBucketSpan,
  estimateUsageCost,
  usageMix,
  usageShareLabel,
  formatBytes,
  formatModelName,
  formatUsd,
  modelColorIndex,
  linePath,
  smoothCurve,
  modelRate,
  rangeStartMs,
  teaserIndex,
  USAGE_TEASER_WINDOWS,
  usageCostUsd,
  usageLevel,
  usageSeries,
  usageTotalSince,
  serverUsage,
  type UsageDay,
  type UsageEvent,
} from "../usage.ts";

function ev(partial: Partial<UsageEvent> & Pick<UsageEvent, "recorded_at" | "workspace_path">): UsageEvent {
  return {
    id: 1,
    workspace_name: "app",
    conversation_id: "c1",
    conversation_title: "Chat",
    model: "grok-4.6",
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    ...partial,
  };
}

describe("formatBytes", () => {
  it("uses a short unit and stays readable", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1536), "1.50 KB");
    assert.equal(formatBytes(12_288), "12 KB");
    assert.equal(formatBytes(200_000), "195 KB");
    assert.equal(formatBytes(2_500_000), "2.38 MB");
  });
});

describe("dayKey", () => {
  it("uses the local calendar day", () => {
    assert.equal(dayKey("2026-09-17T15:30:00.000Z"), dayKey(new Date("2026-09-17T15:30:00.000Z").toISOString()));
    assert.equal(dayKey("not-a-date"), "");
  });
});

describe("rangeStartMs", () => {
  it("starts at local midnight of the first day in the range", () => {
    const now = Date.parse("2026-09-17T18:00:00.000Z");
    const start = new Date(rangeStartMs(7, now));
    assert.equal(start.getHours(), 0);
    assert.equal(start.getMinutes(), 0);
    const spanDays = Math.round((now - start.getTime()) / 86_400_000);
    assert.ok(spanDays >= 6 && spanDays <= 7);
  });

  it("starts 24 hours before now", () => {
    const now = Date.parse("2026-09-17T18:00:00.000Z");
    assert.equal(rangeStartMs("24h", now), now - 24 * 60 * 60 * 1000);
  });
});

describe("buildUsageSnapshot", () => {
  const now = Date.parse("2026-09-17T18:00:00.000Z");

  it("sums tokens, fills empty days, and groups projects", () => {
    const today = new Date(now);
    const yesterday = new Date(now - 86_400_000);
    const events = [
      ev({
        recorded_at: yesterday.toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 1000,
        completion_tokens: 200,
        total_tokens: 1200,
      }),
      ev({
        recorded_at: today.toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 400,
        completion_tokens: 50,
        total_tokens: 450,
      }),
      ev({
        recorded_at: today.toISOString(),
        workspace_path: "/proj/beta",
        workspace_name: "beta",
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now });
    assert.deepEqual(snap.totals, { prompt: 1500, completion: 260, total: 1760 });
    assert.equal(snap.days.length, 7);
    const last = snap.days[snap.days.length - 1];
    const prev = snap.days[snap.days.length - 2];
    assert.equal(last.prompt, 500);
    assert.equal(last.completion, 60);
    assert.equal(prev.prompt, 1000);
    assert.equal(snap.days[0].prompt, 0);
    assert.deepEqual(
      snap.projects.map((p) => p.name),
      ["alpha", "beta"],
    );
    assert.deepEqual(
      snap.models.map((row) => [row.model, row.total]),
      [["grok-4.6", 1760]],
    );
    assert.equal(snap.projects[0].total, 1650);
    assert.equal(snap.projects[1].total, 110);
  });

  it("keeps only the last 24 hours and today's calendar cell", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 25 * 3600_000).toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 900,
        completion_tokens: 100,
        total_tokens: 1000,
      }),
      ev({
        id: 2,
        conversation_id: "c2",
        recorded_at: new Date(now - 2 * 3600_000).toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: "24h", nowMs: now });
    assert.deepEqual(snap.totals, { prompt: 40, completion: 10, total: 50 });
    assert.ok(snap.days.length === 1 || snap.days.length === 2);
    assert.equal(
      snap.days.reduce((sum, day) => sum + day.total, 0),
      50,
    );
  });

  it("filters to one project and ignores events outside the range", () => {
    const events = [
      ev({
        recorded_at: new Date(now - 20 * 86_400_000).toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 9999,
        completion_tokens: 1,
        total_tokens: 10000,
      }),
      ev({
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/alpha",
        workspace_name: "alpha",
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
      }),
      ev({
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/beta",
        workspace_name: "beta",
        prompt_tokens: 80,
        completion_tokens: 8,
        total_tokens: 88,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now, workspacePath: "/proj/beta/" });
    assert.deepEqual(snap.totals, { prompt: 80, completion: 8, total: 88 });
    assert.equal(snap.projects.length, 1);
    assert.equal(snap.projects[0].name, "beta");
  });

  it("splits one model's tokens between this machine and a paired server", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/alpha",
        model: "minimax-m3",
        prompt_tokens: 30,
        completion_tokens: 10,
        total_tokens: 40,
      }),
      ev({
        id: 2,
        conversation_id: "c2",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/hello",
        model: "minimax-m3",
        source: "server:hello:4",
        prompt_tokens: 80,
        completion_tokens: 20,
        total_tokens: 100,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now });
    assert.equal(snap.models.length, 1);
    assert.equal(snap.models[0].total, 140);
    assert.equal(snap.models[0].client, 40);
    assert.equal(snap.models[0].server, 100);
  });
});

describe("estimated cost", () => {
  const now = Date.parse("2026-09-17T18:00:00.000Z");

  it("prices grok-4.6 at the short rate under 200k and the long rate at or above it", () => {
    const events = [
      ev({
        id: 1,
        conversation_id: "short",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.6",
        prompt_tokens: 100_000,
        completion_tokens: 50_000,
        total_tokens: 150_000,
      }),
      ev({
        id: 2,
        conversation_id: "long",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.6",
        prompt_tokens: 1_000_000,
        completion_tokens: 500_000,
        total_tokens: 1_500_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    assert.equal(cost.usd, (100_000 * 2 + 50_000 * 6) / 1_000_000 + (1_000_000 * 4 + 500_000 * 12) / 1_000_000);
    assert.equal(cost.unpricedTokens, 0);
    assert.equal(formatUsd(5), "$5.00");
  });

  it("prices Grok 5 Beta at the beta rate, with long context from 256k", () => {
    const delta = { prompt: 1000, cached: 400, completion: 100, total: 1100 };
    const short = (600 * 1 + 400 * 0.1 + 100 * 3) / 1_000_000;
    assert.equal(usageCostUsd(delta, "grok-5-beta", 200_000), short);
    assert.equal(usageCostUsd(delta, "grok-5-beta", 255_999), short);
    assert.equal(usageCostUsd(delta, "grok-5-beta", 256_000), (600 * 2 + 400 * 0.2 + 100 * 6) / 1_000_000);
    assert.equal(modelRate("grok-5"), null);
  });

  it("uses the long-context rate once the request prompt reaches 200k", () => {
    const short = usageCostUsd({ prompt: 1000, completion: 100, total: 1100 }, "grok-4.5", 199_999);
    const long = usageCostUsd({ prompt: 1000, completion: 100, total: 1100 }, "grok-4.5", 200_000);
    assert.equal(short, (1000 * 2 + 100 * 6) / 1_000_000);
    assert.equal(long, (1000 * 4 + 100 * 12) / 1_000_000);
    assert.equal(modelRate("grok-4.7-latest")?.input, 2);
    assert.equal(modelRate("grok-build-0.1-20260309")?.output, 2);
    assert.equal(modelRate("grok-4.20-0309-reasoning-latest")?.input, 1.25);
    assert.equal(modelRate("grok-4"), null);
    assert.equal(modelRate("not-a-model"), null);
    assert.equal(modelRate("claude-sonnet-4-6")?.input, 3);
    assert.equal(modelRate("claude-sonnet-4-6")?.output, 15);
    assert.equal(modelRate("claude-opus-4-8")?.output, 25);
    assert.equal(modelRate("claude-haiku-4-5")?.input, 1);
    assert.equal(modelRate("claude-sonnet-4-6")?.longContextFrom, undefined);
  });

  it("prices a Claude request separately from Grok", () => {
    const events = [
      ev({
        id: 1,
        conversation_id: "grok",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.6",
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        total_tokens: 1_000_000,
      }),
      ev({
        id: 2,
        conversation_id: "claude",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "claude-sonnet-4-6",
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        total_tokens: 1_000_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    assert.equal(cost.usd, 4 + 3);
    assert.equal(cost.xai, 4);
    assert.equal(cost.anthropic, 3);
    assert.equal(cost.minimax, 0);
    assert.equal(cost.unpricedTokens, 0);
  });

  it("prices MiniMax at the pay-as-you-go list and keeps it out of the other totals", () => {
    const events = [
      ev({
        id: 1,
        conversation_id: "m3",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "MiniMax-M3",
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        total_tokens: 1_000_000,
        cache_read_tokens: 200_000,
      }),
      ev({
        id: 2,
        conversation_id: "flash",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "MiniMax-M3.1-Flash-Preview",
        prompt_tokens: 1_000_000,
        completion_tokens: 1_000_000,
        total_tokens: 2_000_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    const m3 = (800_000 * 0.6 + 200_000 * 0.12) / 1_000_000;
    const flash = (1_000_000 * 0.15 + 1_000_000 * 0.6) / 1_000_000;
    assert.equal(cost.usd, m3 + flash);
    assert.equal(cost.minimax, m3 + flash);
    assert.equal(cost.xai, 0);
    assert.equal(cost.anthropic, 0);
    assert.equal(cost.unpricedTokens, 0);
    assert.equal(cost.byModel["MiniMax-M3"], m3);
    const short = usageCostUsd({ prompt: 1000, completion: 100, total: 1100 }, "MiniMax-M3", 512_000);
    const long = usageCostUsd({ prompt: 1000, completion: 100, total: 1100 }, "MiniMax-M3", 512_001);
    assert.equal(short, (1000 * 0.3 + 100 * 1.2) / 1_000_000);
    assert.equal(long, (1000 * 0.6 + 100 * 2.4) / 1_000_000);
    assert.equal(modelRate("MiniMax-M3.1-Flash")?.cachedInput, 0.015);
    assert.equal(modelRate("MiniMax-M4")?.input, 0.8);
    assert.equal(modelRate("MiniMax-M4")?.output, 3.1);
    assert.equal(modelRate("MiniMax-M4")?.cachedInput, 0.05);
    assert.equal(modelRate("MiniMax-M2.7")?.input, 0.3);
    assert.equal(modelRate("MiniMax-M2.7-highspeed")?.input, 0.6);
    assert.equal(modelRate("MiniMax-M2.7-highspeed")?.output, 2.4);
    assert.equal(formatModelName("MiniMax-M3"), "MiniMax M3");
    assert.equal(formatModelName("MiniMax-M4"), "MiniMax M4");
    assert.equal(formatModelName("MiniMax-M3.1-Flash"), "MiniMax M3.1 Flash");
    // A usage row from the preview id still reads the same.
    assert.equal(formatModelName("MiniMax-M3.1-Flash-Preview"), "MiniMax M3.1 Flash");
    assert.equal(modelRate("MiniMax-M3.1-Flash-Preview")?.input, 0.15);
    assert.equal(modelColorIndex("MiniMax-M3"), modelColorIndex("minimax-m3"));
    // M4 is its own model, so it does not share the M3 swatch.
    assert.notEqual(modelColorIndex("MiniMax-M4"), modelColorIndex("MiniMax-M3"));
  });

  it("prices OpenAI models and switches the whole request at 272,001 tokens", () => {
    assert.equal(modelRate("gpt-6-astra")?.input, 10);
    assert.equal(modelRate("gpt-6-astra")?.cachedInput, 1);
    assert.equal(modelRate("gpt-6-astra")?.output, 50);
    assert.equal(modelRate("gpt-6.1-sol")?.longContextFrom, 272_001);
    assert.equal(modelRate("gpt-6.1-terra")?.cachedInput, 0.05);
    assert.equal(modelRate("gpt-6-luna")?.output, 0.5);
    const short = usageCostUsd({ prompt: 1000, completion: 100, total: 1100, cached: 200 }, "gpt-6.1-sol", 272_000);
    const long = usageCostUsd({ prompt: 1000, completion: 100, total: 1100, cached: 200 }, "gpt-6.1-sol", 272_001);
    assert.equal(short, (800 * 2 + 200 * 0.1 + 100 * 10) / 1_000_000);
    assert.equal(long, (800 * 4 + 200 * 0.2 + 100 * 15) / 1_000_000);
    assert.equal(formatModelName("gpt-6-astra"), "GPT-6 Astra");
    assert.equal(formatModelName("gpt-6.1-sol"), "GPT-6.1 Sol");
    assert.equal(modelColorIndex("gpt-6-astra"), modelColorIndex("GPT-6-Astra"));
    assert.equal(modelColorIndex("gpt-6.1-sol"), 1);
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "gpt-6-luna",
        prompt_tokens: 10_000,
        completion_tokens: 0,
        total_tokens: 10_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    assert.equal(cost.openai, 0.001);
    assert.equal(cost.xai, 0);
    assert.equal(cost.usd, 0.001);
  });

  it("prices DeepSeek at the peak list rate and keeps it off the Grok total", () => {
    assert.equal(modelRate("deepseek-flash")?.input, 0.3);
    assert.equal(modelRate("deepseek-flash")?.cachedInput, 0.006);
    assert.equal(modelRate("deepseek-v4-pro")?.output, 3.96);
    assert.equal(formatModelName("deepseek-flash"), "DeepSeek Flash");
    assert.equal(formatModelName("deepseek-v4-pro"), "DeepSeek V4 Pro");
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "deepseek-flash",
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        total_tokens: 1_000_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    assert.equal(cost.deepseek, 0.3);
    assert.equal(cost.xai, 0);
    assert.equal(cost.usd, 0.3);
  });

  it("splits cached, fresh, and output, and counts only the cache discount as savings", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.7",
        prompt_tokens: 100_000,
        completion_tokens: 1_000,
        total_tokens: 101_000,
        cache_read_tokens: 80_000,
      }),
    ];
    const mix = usageMix(events, { range: 7, nowMs: now });
    assert.equal(mix.cached, 80_000);
    assert.equal(mix.fresh, 20_000);
    assert.equal(mix.completion, 1_000);
    assert.equal(mix.total, 101_000);
    assert.equal(mix.savedUsd, (80_000 * (2 - 0.5)) / 1_000_000);
    assert.equal(usageShareLabel(1, 1_000_000), "<0.1%");
    assert.equal(usageShareLabel(100_000, 100_000), "100%");
  });

  it("prices a cache hit at the cached rate and only the new cache in a later round", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 60_000).toISOString(),
        workspace_path: "/a",
        model: "grok-4.7",
        prompt_tokens: 100_000,
        completion_tokens: 1_000,
        total_tokens: 101_000,
        cache_read_tokens: 80_000,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.7",
        prompt_tokens: 120_000,
        completion_tokens: 500,
        total_tokens: 120_500,
        cache_read_tokens: 90_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    const firstFresh = 20_000;
    const firstCached = 80_000;
    const secondPrompt = 120_000 - 100_000 - 1_000;
    const secondCached = 90_000 - 80_000;
    const fresh = firstFresh + (secondPrompt - secondCached);
    const cached = firstCached + secondCached;
    const completion = 1_000 + 500;
    const expected = (fresh * 2 + cached * 0.5 + completion * 6) / 1_000_000;
    assert.ok(Math.abs(cost.usd - expected) < 1e-9);
    assert.equal(cost.xai, cost.usd);
  });

  it("prices a long-context cache hit at the long cached rate", () => {
    const cached = usageCostUsd(
      { prompt: 1_000_000, completion: 0, total: 1_000_000, cached: 1_000_000 },
      "grok-4.6",
      1_000_000,
    );
    assert.equal(cached, 1);
    const mixed = usageCostUsd(
      { prompt: 1_000, completion: 0, total: 1_000, cached: 400 },
      "grok-4.5",
      200_000,
    );
    assert.equal(mixed, (600 * 4 + 400 * 0.6) / 1_000_000);
  });

  it("prices only the new tokens in a tool loop and skips unknown models", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 60_000).toISOString(),
        workspace_path: "/a",
        model: "grok-4.7",
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "grok-4.7",
        prompt_tokens: 1500,
        completion_tokens: 50,
        total_tokens: 1550,
      }),
      ev({
        id: 3,
        conversation_id: "other",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "mystery",
        prompt_tokens: 10_000,
        completion_tokens: 0,
        total_tokens: 10_000,
      }),
    ];
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    const prompt = 1000 + (1500 - 1000 - 100);
    const completion = 100 + 50;
    assert.equal(cost.usd, (prompt * 2 + completion * 6) / 1_000_000);
    assert.equal(cost.unpricedTokens, 10_000);
    assert.equal(formatUsd(0.0042), "$0.0042");
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(120.4), "$120");
  });

  it("follows the selected project and ignores events outside the range", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 20 * 86_400_000).toISOString(),
        workspace_path: "/proj/alpha",
        model: "grok-4.6",
        prompt_tokens: 100_000,
        completion_tokens: 0,
        total_tokens: 100_000,
      }),
      ev({
        id: 2,
        conversation_id: "beta",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/beta",
        model: "grok-4.6",
        prompt_tokens: 100_000,
        completion_tokens: 0,
        total_tokens: 100_000,
      }),
    ];
    const alpha = estimateUsageCost(events, { range: 7, nowMs: now, workspacePath: "/proj/alpha/" });
    const beta = estimateUsageCost(events, { range: 7, nowMs: now, workspacePath: "/proj/beta" });
    assert.equal(alpha.usd, 0);
    assert.equal(beta.usd, 0.2);
  });
});

describe("tool-loop usage", () => {
  const now = Date.parse("2026-09-17T18:02:00.000Z");

  it("counts a growing tool loop once instead of summing every resent prompt", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 120_000).toISOString(),
        workspace_path: "/proj/coat",
        prompt_tokens: 1500,
        completion_tokens: 190,
        total_tokens: 1690,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now - 60_000).toISOString(),
        workspace_path: "/proj/coat",
        prompt_tokens: 2200,
        completion_tokens: 30,
        total_tokens: 2230,
      }),
      ev({
        id: 3,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/coat",
        prompt_tokens: 2400,
        completion_tokens: 20,
        total_tokens: 2420,
      }),
    ];
    assert.equal(usageTotalSince(events, now - 6 * 3600_000, now), 2420);
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now });
    assert.equal(snap.totals.total, 2420);
    assert.equal(snap.totals.prompt, 1500 + (2200 - 1500 - 190) + (2400 - 2200 - 30));
    assert.equal(snap.totals.completion, 190 + 30 + 20);
  });

  it("does not count a duplicated request twice", () => {
    const recorded_at = new Date(now).toISOString();
    const events = [
      ev({ id: 1, recorded_at, workspace_path: "/a", prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }),
      ev({ id: 2, recorded_at, workspace_path: "/a", prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }),
    ];
    assert.equal(usageTotalSince(events, now - 60_000, now), 120);
  });

  it("starts a new series when the same conversation switches models", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 120_000).toISOString(),
        workspace_path: "/a",
        model: "grok-4.6",
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        model: "claude-sonnet-4-6",
        prompt_tokens: 800,
        completion_tokens: 50,
        total_tokens: 850,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now });
    assert.equal(snap.totals.prompt, 1800);
    assert.equal(snap.totals.completion, 150);
    assert.equal(snap.totals.total, 1950);
    assert.deepEqual(
      snap.models.map((row) => [row.model, row.total]),
      [
        ["grok-4.6", 1100],
        ["claude-sonnet-4-6", 850],
      ],
    );
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    assert.equal(cost.usd, (1000 * 2 + 100 * 6) / 1_000_000 + (800 * 3 + 50 * 15) / 1_000_000);
    assert.equal(cost.unpricedTokens, 0);
  });

  it("does not recount a prompt that stays the same while completion changes", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 120_000).toISOString(),
        workspace_path: "/a",
        prompt_tokens: 206_406,
        completion_tokens: 223,
        total_tokens: 206_629,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now - 60_000).toISOString(),
        workspace_path: "/a",
        prompt_tokens: 206_406,
        completion_tokens: 176,
        total_tokens: 206_582,
      }),
      ev({
        id: 3,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/a",
        prompt_tokens: 206_406,
        completion_tokens: 232,
        total_tokens: 206_638,
      }),
    ];
    const snap = buildUsageSnapshot(events, { range: 7, nowMs: now });
    assert.equal(snap.totals.prompt, 206_406);
    assert.equal(snap.totals.completion, 223 + 176 + 232);
    assert.equal(snap.totals.total, 206_406 + 223 + 176 + 232);
    const cost = estimateUsageCost(events, { range: 7, nowMs: now });
    const longInput = 4;
    const longOutput = 12;
    assert.equal(cost.usd, (206_406 * longInput + (223 + 176 + 232) * longOutput) / 1_000_000);
  });
});

describe("usage teaser windows", () => {
  const now = Date.parse("2026-09-17T18:00:00.000Z");

  it("sums tokens inside each rolling window", () => {
    const events = [
      ev({ id: 1, recorded_at: new Date(now - 10 * 60_000).toISOString(), workspace_path: "/a", prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 }),
      ev({ id: 2, conversation_id: "c2", recorded_at: new Date(now - 90 * 60_000).toISOString(), workspace_path: "/a", prompt_tokens: 160, completion_tokens: 40, total_tokens: 200 }),
      ev({ id: 3, conversation_id: "c3", recorded_at: new Date(now - 5 * 3600_000).toISOString(), workspace_path: "/a", prompt_tokens: 320, completion_tokens: 80, total_tokens: 400 }),
      ev({ id: 4, conversation_id: "c4", recorded_at: new Date(now - 10 * 3600_000).toISOString(), workspace_path: "/a", prompt_tokens: 640, completion_tokens: 160, total_tokens: 800 }),
    ];
    assert.equal(usageTotalSince(events, now - 30 * 60_000, now), 100);
    assert.equal(usageTotalSince(events, now - 2 * 3600_000, now), 300);
    assert.equal(usageTotalSince(events, now - 6 * 3600_000, now), 700);
    assert.equal(usageTotalSince(events, now - 12 * 3600_000, now), 1500);
  });

  it("walks 30m, 2h, 6h, 12h every 5 seconds", () => {
    assert.equal(USAGE_TEASER_WINDOWS.map((w) => w.label).join(","), "30m,2h,6h,12h");
    assert.equal(teaserIndex(0, 0), 0);
    assert.equal(teaserIndex(4999, 0), 0);
    assert.equal(teaserIndex(5000, 0), 1);
    assert.equal(teaserIndex(15_000, 0), 3);
    assert.equal(teaserIndex(20_000, 0), 0);
  });
});

describe("usageSeries", () => {
  const now = Date.parse("2026-09-17T18:00:00.000Z");
  const since = now - 30 * 60_000;

  it("buckets tokens across the window and ignores outsiders", () => {
    const events = [
      ev({ id: 1, recorded_at: new Date(since - 1).toISOString(), workspace_path: "/a", prompt_tokens: 900, completion_tokens: 99, total_tokens: 999 }),
      ev({ id: 2, conversation_id: "c2", recorded_at: new Date(since).toISOString(), workspace_path: "/a", prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }),
      ev({ id: 3, conversation_id: "c3", recorded_at: new Date(since + 2 * 60_000).toISOString(), workspace_path: "/a", prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }),
      ev({ id: 4, conversation_id: "c4", recorded_at: new Date(since + 2 * 60_000 + 1).toISOString(), workspace_path: "/a", prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }),
      ev({ id: 5, conversation_id: "c5", recorded_at: new Date(now).toISOString(), workspace_path: "/a", prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }),
      ev({ id: 6, conversation_id: "c6", recorded_at: new Date(now + 1).toISOString(), workspace_path: "/a", prompt_tokens: 800, completion_tokens: 88, total_tokens: 888 }),
    ];
    const series = usageSeries(events, since, now, 15);
    assert.equal(series.length, 15);
    assert.equal(series[0], 10);
    assert.equal(series[1], 25);
    assert.equal(series[14], 40);
    assert.equal(
      series.reduce((sum, n) => sum + n, 0),
      75,
    );
  });

  it("returns zero buckets when empty or inverted", () => {
    assert.deepEqual(usageSeries([], since, now, 4), [0, 0, 0, 0]);
    assert.deepEqual(usageSeries([], now, since, 3), [0, 0, 0]);
  });
});

describe("buildUsageTrend", () => {
  const now = Date.parse("2026-09-17T18:30:00.000Z");

  it("puts the last 24 hours into hourly buckets", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 23 * 3600_000).toISOString(),
        workspace_path: "/a",
        total_tokens: 100,
        prompt_tokens: 80,
        completion_tokens: 20,
      }),
      ev({
        id: 2,
        conversation_id: "c2",
        recorded_at: new Date(now - 30 * 60_000).toISOString(),
        workspace_path: "/a",
        total_tokens: 40,
        prompt_tokens: 30,
        completion_tokens: 10,
      }),
      ev({
        id: 3,
        recorded_at: new Date(now - 25 * 3600_000).toISOString(),
        workspace_path: "/a",
        total_tokens: 999,
      }),
    ];
    const trend = buildUsageTrend(events, { range: "24h", nowMs: now });
    assert.equal(trend.points.length, 24);
    assert.equal(trend.totals.total, 140);
    assert.equal(trend.points[0].total, 100);
    assert.equal(trend.points[23].total, 40);
    const current = new Date(now);
    current.setMinutes(0, 0, 0);
    assert.equal(trend.points[23].atMs, current.getTime());
    assert.equal(trend.points[23].label, current.toLocaleTimeString(undefined, { hour: "numeric" }));
    assert.ok(trend.points[0].label.length > 0);
  });

  it("uses one point per day for 30 days and can filter a project", () => {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 29);
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(start.getTime() + 3600_000).toISOString(),
        workspace_path: "/proj/alpha",
        total_tokens: 50,
        prompt_tokens: 40,
        completion_tokens: 10,
      }),
      ev({
        id: 2,
        conversation_id: "c2",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/proj/beta",
        total_tokens: 70,
        prompt_tokens: 60,
        completion_tokens: 10,
      }),
    ];
    const all = buildUsageTrend(events, { range: 30, nowMs: now });
    assert.equal(all.points.length, 30);
    assert.equal(all.points[0].total, 50);
    assert.equal(all.points[29].total, 70);
    assert.equal(all.totals.total, 120);
    const alpha = buildUsageTrend(events, { range: 30, nowMs: now, workspacePath: "/proj/alpha/" });
    assert.equal(alpha.totals.total, 50);
    assert.equal(alpha.points[29].total, 0);
  });

  it("keeps each model on the point that recorded it", () => {
    const hour = new Date(now);
    hour.setMinutes(0, 0, 0);
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(hour.getTime() + 5 * 60_000).toISOString(),
        workspace_path: "/a",
        model: "grok-4.6",
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
      }),
      ev({
        id: 2,
        conversation_id: "c2",
        recorded_at: new Date(hour.getTime() + 15 * 60_000).toISOString(),
        workspace_path: "/a",
        model: "claude-sonnet-4-6",
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
      }),
      ev({
        id: 3,
        conversation_id: "c3",
        recorded_at: new Date(hour.getTime() + 25 * 60_000).toISOString(),
        workspace_path: "/a",
        model: "claude-sonnet-4-6",
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      }),
    ];
    const trend = buildUsageTrend(events, { range: "24h", nowMs: now });
    const used = trend.points.filter((point) => point.total > 0);
    assert.equal(used.length, 1);
    assert.equal(used[0].total, 185);
    assert.deepEqual(
      used[0].models.map((row) => [row.model, row.total]),
      [
        ["grok-4.6", 120],
        ["claude-sonnet-4-6", 65],
      ],
    );
    assert.equal(formatModelName("claude-sonnet-4-6"), "Claude Sonnet 4.6");
    assert.equal(formatModelName("grok-4.6"), "grok-4.6");
    assert.equal(formatModelName("  "), "Unknown model");
    assert.equal(modelColorIndex("grok-4.6"), modelColorIndex("grok-4.6"));
    assert.notEqual(modelColorIndex("grok-4.6"), modelColorIndex("claude-sonnet-4-6"));
    assert.notEqual(modelColorIndex("claude-opus-4-8"), modelColorIndex("claude-haiku-4-5"));
    assert.equal(modelColorIndex(""), 7);
  });

  it("names an hour for 24h and 7d, and a day for 30d", () => {
    const at = new Date(now);
    at.setHours(10, 0, 0, 0);
    const hour = at.toLocaleTimeString(undefined, { hour: "numeric" });
    const next = new Date(at.getTime() + 60 * 60 * 1000).toLocaleTimeString(undefined, { hour: "numeric" });
    assert.equal(trendBucketSpan("24h", at.getTime()), `${hour} – ${next}`);
    assert.equal(
      trendBucketSpan(7, at.getTime()),
      `${at.toLocaleDateString(undefined, { weekday: "short" })}, ${hour} – ${next}`,
    );
    assert.equal(
      trendBucketSpan(30, at.getTime()),
      at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }),
    );
    assert.equal(trendBucketSpan(90, at.getTime()), trendBucketSpan(30, at.getTime()));
  });

  it("puts the top gridline on a round ceiling at or above the busiest point", () => {
    assert.equal(chartCeiling(0), 0);
    assert.equal(chartCeiling(-4), 0);
    assert.equal(chartCeiling(Number.NaN), 0);
    // A 119k day used to be labelled 100k, with the spike drawn above the line.
    assert.equal(chartCeiling(119_000), 200_000);
    assert.equal(chartCeiling(100_000), 100_000);
    assert.equal(chartCeiling(100_001), 200_000);
    assert.equal(chartCeiling(250_000), 250_000);
    assert.equal(chartCeiling(250_001), 500_000);
    assert.equal(chartCeiling(644_000), 1_000_000);
    assert.equal(chartCeiling(1), 1);
    assert.equal(chartCeiling(2.4), 2.5);
  });

  it("sums an inclusive dragged span and ignores the order of the ends", () => {
    const trend = buildUsageTrend(
      [
        ev({
          id: 1,
          recorded_at: new Date(now - 3 * 3600_000).toISOString(),
          workspace_path: "/a",
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
        }),
        ev({
          id: 2,
          conversation_id: "c2",
          recorded_at: new Date(now - 2 * 3600_000).toISOString(),
          workspace_path: "/a",
          prompt_tokens: 40,
          completion_tokens: 10,
          total_tokens: 50,
        }),
      ],
      { range: "24h", nowMs: now },
    );
    const used = trend.points.map((point, index) => (point.total > 0 ? index : -1)).filter((index) => index >= 0);
    assert.equal(used.length, 2);
    assert.deepEqual(sumTrendRange(trend.points, used[0], used[1]), { prompt: 140, completion: 30, total: 170 });
    assert.deepEqual(sumTrendRange(trend.points, used[1], used[0]).total, 170);
    assert.equal(sumTrendRange(trend.points, used[0], used[0]).total, 120);
    assert.equal(sumTrendRange([], 0, 4).total, 0);
  });

  it("counts a tool loop once inside a 7 day hourly series", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now - 2 * 3600_000).toISOString(),
        workspace_path: "/a",
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
      }),
      ev({
        id: 2,
        recorded_at: new Date(now - 3600_000).toISOString(),
        workspace_path: "/a",
        prompt_tokens: 1500,
        completion_tokens: 50,
        total_tokens: 1550,
      }),
    ];
    const trend = buildUsageTrend(events, { range: 7, nowMs: now });
    assert.equal(trend.points.length, 7 * 24);
    assert.equal(trend.totals.total, 1550);
    assert.equal(
      trend.points.reduce((sum, point) => sum + point.total, 0),
      1550,
    );
  });

  it("uses one point per day for 90 days", () => {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 89);
    const trend = buildUsageTrend(
      [
        ev({
          id: 1,
          recorded_at: new Date(start.getTime() + 3600_000).toISOString(),
          workspace_path: "/a",
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        }),
      ],
      { range: 90, nowMs: now },
    );
    assert.equal(trend.points.length, 90);
    assert.equal(trend.points[0].total, 15);
    assert.equal(trend.totals.total, 15);
  });
});

describe("smoothCurve", () => {
  it("needs two points and keeps a peak from bowing past itself", () => {
    assert.equal(smoothCurve([]), "");
    assert.equal(smoothCurve([{ x: 0, y: 1 }]), "");
    assert.equal(smoothCurve([{ x: 0, y: 0 }, { x: 10, y: 4 }]), "M 0.0 0.0 L 10.0 4.0");
    const d = smoothCurve([
      { x: 0, y: 40 },
      { x: 50, y: 0 },
      { x: 100, y: 40 },
    ]);
    assert.match(d, /^M 0\.0 40\.0 C /);
    const ys = [...d.matchAll(/-?\d+\.\d+/g)].map(Number).filter((_, index) => index % 2 === 1);
    for (const y of ys) assert.ok(y >= -0.05 && y <= 40.05, String(y));
  });
});

describe("linePath", () => {
  it("builds a polyline across the plot", () => {
    assert.equal(linePath([], 100, 40, 4), "");
    assert.equal(linePath([0], 100, 40, 4), "");
    const d = linePath([0, 10, 5], 100, 40, 0);
    assert.match(d, /^M /);
    assert.match(d, / L /);
  });

  it("draws an empty series through the vertical middle", () => {
    assert.equal(linePath([0, 0, 0], 100, 40, 0), "M 0.0 20.0 L 50.0 20.0 L 100.0 20.0");
  });
});

function day(date: string, total = 0): UsageDay {
  return { date, prompt: total, completion: 0, total };
}

describe("usageLevel", () => {
  it("maps zero or empty max to the empty bucket", () => {
    assert.equal(usageLevel(0, 100), 0);
    assert.equal(usageLevel(10, 0), 0);
    assert.equal(usageLevel(-1, 100), 0);
  });

  it("splits positive totals into four GitHub-style buckets", () => {
    assert.equal(usageLevel(1, 100), 1);
    assert.equal(usageLevel(25, 100), 1);
    assert.equal(usageLevel(26, 100), 2);
    assert.equal(usageLevel(50, 100), 2);
    assert.equal(usageLevel(51, 100), 3);
    assert.equal(usageLevel(75, 100), 3);
    assert.equal(usageLevel(76, 100), 4);
    assert.equal(usageLevel(100, 100), 4);
  });
});

describe("buildUsageGrid", () => {
  it("returns no weeks for an empty range", () => {
    assert.deepEqual(buildUsageGrid([]), []);
  });

  it("pads to Sunday–Saturday weeks and keeps out-of-range cells empty", () => {
    const weeks = buildUsageGrid([
      day("2026-09-11", 10),
      day("2026-09-12", 0),
      day("2026-09-13", 0),
      day("2026-09-14", 0),
      day("2026-09-15", 0),
      day("2026-09-16", 0),
      day("2026-09-17", 100),
    ]);
    assert.equal(weeks.length, 2);
    assert.equal(weeks[0].cells.length, 7);
    assert.equal(weeks[0].cells[0].date, "2026-09-06");
    assert.equal(weeks[0].cells[0].inRange, false);
    assert.equal(weeks[0].cells[5].date, "2026-09-11");
    assert.equal(weeks[0].cells[5].inRange, true);
    assert.equal(weeks[0].cells[5].total, 10);
    assert.equal(weeks[0].cells[5].level, 1);
    assert.equal(weeks[1].cells[4].date, "2026-09-17");
    assert.equal(weeks[1].cells[4].total, 100);
    assert.equal(weeks[1].cells[4].level, 4);
    assert.equal(weeks[1].cells[6].date, "2026-09-19");
    assert.equal(weeks[1].cells[6].inRange, false);
  });

  it("labels the first week and the week that contains the 1st", () => {
    const days: UsageDay[] = [];
    for (let d = 28; d <= 31; d++) days.push(day(`2026-08-${d}`, 1));
    for (let d = 1; d <= 10; d++) days.push(day(`2026-09-${String(d).padStart(2, "0")}`, 1));
    const weeks = buildUsageGrid(days);
    assert.equal(weeks[0].monthLabel, "Aug");
    const labeled = weeks.filter((week) => week.monthLabel);
    assert.ok(labeled.some((week) => week.monthLabel === "Sep"));
  });
});

describe("serverUsage", () => {
  const now = Date.parse("2026-09-17T18:00:00.000Z");

  it("counts turns copied from that server and skips local turns and other servers", () => {
    const events = [
      ev({
        id: 1,
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/Users/me/mounts/office",
        model: "grok-4.6",
        source: "server:/users/me/mounts/office:4",
        prompt_tokens: 1000,
        completion_tokens: 200,
        total_tokens: 1200,
      }),
      ev({
        id: 2,
        conversation_id: "local",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/Users/me/mounts/office",
        model: "grok-4.6",
        prompt_tokens: 5000,
        completion_tokens: 0,
        total_tokens: 5000,
      }),
      ev({
        id: 3,
        conversation_id: "other",
        recorded_at: new Date(now).toISOString(),
        workspace_path: "/Users/me/mounts/lab",
        model: "grok-4.6",
        source: "server:/users/me/mounts/lab:1",
        prompt_tokens: 800,
        completion_tokens: 0,
        total_tokens: 800,
      }),
    ];
    const usage = serverUsage(events, ["/users/me/mounts/office/"], 30, now);
    assert.equal(usage.tokens, 1200);
    assert.equal(usage.usd, (1000 * 2 + 200 * 6) / 1_000_000);
    assert.deepEqual(serverUsage(events, [], 30, now), { tokens: 0, usd: 0 });
  });
});
