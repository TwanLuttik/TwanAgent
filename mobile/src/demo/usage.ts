// Made-up plan limits and usage history for the demo.
import { PROVIDER_NAMES, sortUsage } from "../lib/usage.ts";
import type { UsageAccount, UsageAccounts, UsageBucket, UsageGroup, UsageHistory, UsageProvider, UsageProviderGroup, UsageRange, UsageReport, UsageWindow } from "../protocol/types.ts";

export type DemoUsage = "normal" | "empty" | "offline" | "old" | "loading";

const HOUR = 3600000;
const DAY = 24 * HOUR;

const win = (id: string, label: string, used: number, length: number, left: number, now: number): UsageWindow => ({ id, label, used_percent: used, window_ms: length, resets_at: now + left });

export function demoAccounts(now = Date.now(), empty = false): UsageAccounts {
  if (empty) return { fetched_at: now, accounts: [] };
  const accounts: UsageAccount[] = [
    { id: "a1", provider: "anthropic", name: "Claude", detail: "Max 20x", connected: true, fetched_at: now, windows: [win("five_hour", "5h", 68, 5 * HOUR, 2.6 * HOUR, now), win("seven_day", "Week", 41, 7 * DAY, 3.2 * DAY, now), win("seven_day_opus", "Opus week", 22, 7 * DAY, 3.2 * DAY, now)] },
    { id: "a2", provider: "xai", name: "Grok", detail: "SuperGrok Heavy", connected: true, fetched_at: now, windows: [win("weekly", "Week", 37, 7 * DAY, 2.4 * DAY, now)] },
    { id: "a3", provider: "anthropic", name: "Claude", detail: "dev@example.com", connected: true, fetched_at: now, windows: [win("five_hour", "5h", 12, 5 * HOUR, 3.5 * HOUR, now), win("seven_day", "Week", 18, 7 * DAY, 4.6 * DAY, now)] },
    { id: "a4", provider: "deepseek", name: "DeepSeek", connected: true, windows: [], balance_cents: 1842, balance_currency: "USD" },
    { id: "a5", provider: "openai", name: "OpenAI", connected: true, windows: [], credit_status: "api" },
    { id: "a6", provider: "minimax", name: "MiniMax", connected: false, windows: [] },
  ];
  return { fetched_at: now, accounts };
}

/** id, name, provider, share, dollars per million tokens, share on a server. */
const MODELS: [string, string, UsageProvider, number, number, number][] = [
  ["claude-opus-5-5", "Claude Opus 5.5", "anthropic", 0.3, 0.9, 0.2],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5", "anthropic", 0.16, 0.7, 0],
  ["claude-haiku-4-5", "Claude Haiku 4.5", "anthropic", 0.04, 0.25, 0],
  ["grok-4.7", "Grok 4.7", "xai", 0.27, 0.6, 0.35],
  ["grok-4.6", "Grok 4.6", "xai", 0.05, 0.7, 0],
  ["gpt-6.1-sol", "GPT-6.1 Sol", "openai", 0.08, 1.1, 0],
  ["deepseek-flash", "DeepSeek Flash", "deepseek", 0.08, 0.08, 0.6],
  ["local-coder", "Local Coder", "other", 0.02, 0, 0],
];
const PROJECTS: [string, number, number][] = [["Atlas", 0.46, 0], ["Billing", 0.27, 0.8], ["Infrastructure", 0.15, 1], ["Website", 0.08, 0], ["Scratch", 0.04, 0]];

/** The same noise for the same moment, so ranges agree with each other. */
function noise(n: number) {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function report(range: UsageRange, now: number, empty: boolean): UsageReport {
  const hourly = range === "24h";
  const count = hourly ? 24 : parseInt(range, 10);
  const today = new Date(now);
  const totals = new Map<string, number>();
  const buckets: UsageBucket[] = Array.from({ length: count }, (_, i) => {
    const at = hourly ? now - (24 - i) * HOUR : new Date(today.getFullYear(), today.getMonth(), today.getDate() - (count - 1 - i)).getTime();
    const b: UsageBucket = { at, tokens: 0, usd: 0, by_provider: {} };
    if (empty) return b;
    const key = hourly ? Math.floor(at / HOUR) : Math.floor((at + 12 * HOUR) / DAY);
    const d = new Date(at + (hourly ? 0 : 12 * HOUR));
    let load: number;
    if (hourly) {
      const h = d.getHours();
      load = 4.5e6 * (h < 7 ? (noise(key) > 0.8 ? 0.2 : 0) : (h > 8 && h < 19 ? 1 : 0.45) * (0.25 + noise(key) * 1.2));
    } else {
      const weekend = d.getDay() === 0 || d.getDay() === 6;
      const trend = 0.55 + 0.6 * (1 - (count - 1 - i) / 90);
      load = noise(key) < (weekend ? 0.25 : 0.05) ? 0 : (weekend ? 0.45 : 1) * trend * (0.4 + noise(key + 0.5) * 1.1) * 42e6;
    }
    MODELS.forEach(([id, , provider, share, rate], m) => {
      const tokens = Math.round(load * share * (0.3 + noise(key * 7 + m) * 1.4));
      if (!tokens) return;
      const usd = (tokens / 1e6) * rate;
      totals.set(id, (totals.get(id) ?? 0) + tokens);
      const part = (b.by_provider[provider] ??= { tokens: 0, usd: 0 });
      part.tokens += tokens;
      part.usd += usd;
      b.tokens += tokens;
      b.usd += usd;
    });
    return b;
  });

  const providers = new Map<UsageProvider, UsageProviderGroup>();
  let unpriced = 0;
  for (const [id, name, provider, , rate, server] of MODELS) {
    const tokens = totals.get(id) ?? 0;
    if (!tokens) continue;
    const g: UsageGroup = { id, name, provider, tokens, usd: (tokens / 1e6) * rate, server_tokens: Math.round(tokens * server), priced: rate > 0 };
    if (!g.priced) unpriced += tokens;
    const p = providers.get(provider) ?? { id: provider, name: PROVIDER_NAMES[provider], provider, tokens: 0, usd: 0, server_tokens: 0, priced: false, models: [] };
    p.tokens += g.tokens;
    p.usd += g.usd;
    p.server_tokens += g.server_tokens;
    p.priced ||= g.priced;
    p.models.push(g);
    providers.set(provider, p);
  }
  const tokens = buckets.reduce((s, b) => s + b.tokens, 0);
  const usd = buckets.reduce((s, b) => s + b.usd, 0);
  const r: UsageReport = {
    range,
    tokens,
    usd,
    buckets,
    providers: sortUsage([...providers.values()].map((p) => ({ ...p, models: sortUsage(p.models, "tokens") })), "tokens"),
    projects: tokens ? PROJECTS.map(([name, share, server]) => ({ id: name, name, provider: "other" as const, tokens: Math.round(tokens * share), usd: usd * share, server_tokens: Math.round(tokens * share * server), priced: true })) : [],
    mix: { input: Math.round(tokens * 0.14), cached: Math.round(tokens * 0.82), output: Math.round(tokens * 0.04), saved_usd: usd * 2.6 },
    unpriced_tokens: unpriced,
    chats: tokens ? Math.max(3, Math.round(tokens / 9e6)) : 0,
  };
  if (tokens) r.avg_turn_ms = 74000 + count * 310;
  return r;
}

export function demoHistory(now = Date.now(), empty = false): UsageHistory {
  return { generated_at: now, reports: (["24h", "7d", "30d", "90d"] as const).map((r) => report(r, now, empty)) };
}
