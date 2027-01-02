import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { it } from "node:test";
import { setCustomModels, type ProviderId } from "../provider.ts";
import { rangeStartMs, usageMix, type UsageEvent, type UsageRange } from "../usage.ts";
import { buildUsageReport, sortUsage, type UsageGroup } from "../usage-report.ts";

// The Rust host computes the same reports for phones and checks them against this file
// (src-tauri/service/src/mobile/usage.rs). After changing prices or the math, rewrite it:
// UPDATE_USAGE_PARITY=1 node --experimental-strip-types --test src/lib/tests/usage-parity.test.ts
const file = new URL("./fixtures/usage-parity.json", import.meta.url);

process.env.TZ = "Etc/GMT-2"; // Two hours east of UTC, without daylight saving.
const offset = 120;
const HOUR = 3_600_000;
const now = Date.parse("2026-06-15T21:30:00.000Z");

const custom: [string, ProviderId, string][] = [
  ["house-model", "openai", "House model"],
  ["grok-4.7-tuned", "anthropic", ""],
  ["plain-custom", "xai", ""],
];

const models = [
  "grok-4.7",
  "grok-5-beta",
  "Grok-4.5-latest",
  "claude-opus-5-5-20260101",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "MiniMax-M3",
  "MiniMax-M2.7-highspeed",
  "MiniMax-M3.1-Flash-Preview",
  "gpt-6.1-sol",
  "gpt-6-luna-preview",
  "deepseek-v4-pro",
  "house-model",
  "grok-4.7-tuned",
  "plain-custom",
  "mystery",
  "",
];
const projects = [
  ["/work/app", "app"],
  ["/Work/App/", "app"],
  ["/work/site", ""],
  ["/work/api", "Billing API"],
];

function events(): UsageEvent[] {
  let seed = 7;
  const roll = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const out: UsageEvent[] = [];
  const ages = [0, 0.5, 3, 3, 9, 23.9, 24, 24.1, 30, 60, 100, 140, 170, 200, 400, 700, 720, 900, 1500, 2100, 2150, 2159, 2160, 2300, -2];
  ages.forEach((age, i) => {
    for (let k = 0; k < 2; k++) {
      const model = models[(i * 2 + k) % models.length]!;
      const [path, name] = projects[(i + k) % projects.length]!;
      let prompt = 20_000 + roll(600_000);
      let completion = 500 + roll(9000);
      let cached = roll(prompt);
      for (let round = 0; round < 4; round++) {
        if (round === 1 || round === 3) {
          prompt += completion + roll(30_000);
          cached = Math.min(prompt, cached + roll(40_000));
          completion = 300 + roll(5000);
        } else if (round === 2 && i % 3 === 0) completion += 17;
        else if (round === 2 && i % 3 === 1) prompt = 5000 + roll(5000);
        out.push({
          id: out.length + 1,
          recorded_at: new Date(now - age * HOUR - (3 - round) * (age === 3 ? 0 : 60_000)).toISOString(),
          workspace_path: path!,
          workspace_name: name!,
          conversation_id: i % 7 === 6 ? "" : `c${i % 9}`,
          conversation_title: "",
          model,
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
          ...(i % 5 ? { cache_read_tokens: cached } : {}),
          duration_ms: i % 4 ? 1000 + roll(60_000) : null,
          source: i % 3 === 2 ? `server:x:${out.length}` : "",
        });
      }
    }
  });
  return out;
}

const group = (g: UsageGroup, id = "") => ({ id, name: g.name, provider: g.provider, tokens: g.tokens, usd: g.usd, server_tokens: g.server, priced: g.priced });

function report(rows: UsageEvent[], range: UsageRange) {
  const r = buildUsageReport(rows, { range, nowMs: now });
  const mix = usageMix(rows, { range, nowMs: now });
  return {
    range: range === "24h" ? range : `${range}d`,
    tokens: r.tokens,
    usd: r.usd,
    buckets: r.buckets.map((b) => ({ at: b.atMs, tokens: b.tokens, usd: b.usd, by_provider: b.byProvider })),
    providers: r.providers.map((p) => ({ ...group(p, p.key), models: sortUsage(p.models, "tokens").map((m) => group(m)) })),
    projects: r.projects.slice(0, 30).map((p) => group(p)),
    mix: { input: mix.fresh, cached: mix.cached, output: mix.completion, saved_usd: mix.savedUsd },
    unpriced_tokens: r.unpricedTokens,
    chats: r.chats.length,
    ...(r.avgDurationMs == null ? {} : { avg_turn_ms: Math.round(r.avgDurationMs) }),
  };
}

function close(a: unknown, b: unknown, at: string) {
  if (typeof a === "number" && typeof b === "number") return assert.ok(Math.abs(a - b) < 1e-9, `${at}: ${a} != ${b}`);
  if (a && b && typeof a === "object" && typeof b === "object") {
    const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
    assert.deepEqual(Object.keys(x), Object.keys(y), at);
    for (const k of Object.keys(x)) close(x[k], y[k], `${at}.${k}`);
    return;
  }
  assert.equal(a, b, at);
}

it("matches the usage reports the host computes for phones", () => {
  assert.equal(-new Date(now).getTimezoneOffset(), offset);
  setCustomModels(custom.map(([id, provider, name]) => ({ id, provider, name, context_window: null, removed: false })));
  try {
    const all = events();
    const since = new Date(rangeStartMs(90, now)).toISOString();
    const loaded = all.filter((e) => e.recorded_at >= since);
    const fixture = { now, utc_offset_minutes: offset, custom, events: all, reports: (["24h", 7, 30, 90] as const).map((r) => report(loaded, r)) };
    if (process.env.UPDATE_USAGE_PARITY) {
      mkdirSync(new URL(".", file), { recursive: true });
      const lines = (rows: unknown[]) => `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]`;
      writeFileSync(file, `{"now":${now},"utc_offset_minutes":${offset},"custom":${JSON.stringify(custom)},\n"events":${lines(all)},\n"reports":${lines(fixture.reports)}}\n`);
    }
    close(JSON.parse(JSON.stringify(fixture)), JSON.parse(readFileSync(file, "utf8")), "fixture");
  } finally {
    setCustomModels([]);
  }
});
