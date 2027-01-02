// Tolerant readers for usage.accounts and usage.history.
import { arr, num, obj, str } from "./normalize.ts";
import type { CreditStatus, UsageAccount, UsageAccounts, UsageAmount, UsageBucket, UsageGroup, UsageHistory, UsageProvider, UsageRange, UsageReport, UsageWindow } from "./types.ts";

type Obj = Record<string, unknown>;
const PROVIDERS: readonly UsageProvider[] = ["xai", "anthropic", "minimax", "openai", "deepseek", "other"];
export const USAGE_RANGES: readonly UsageRange[] = ["24h", "7d", "30d", "90d"];
const CREDIT: readonly CreditStatus[] = ["available", "exhausted", "api"];

const provider = (v: unknown, fallback: UsageProvider = "other") => (PROVIDERS.includes(v as UsageProvider) ? (v as UsageProvider) : fallback);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const amount = (v: unknown) => Math.max(0, num(v));
const short = (v: unknown, max = 120) => str(v).slice(0, max);
const list = (v: unknown, max: number) => arr(v).slice(0, max).map(obj);

function usageWindow(o: Obj, i: number): UsageWindow {
  const w: UsageWindow = { id: short(o.id, 200) || `w${i}`, label: short(o.label), used_percent: Math.min(100, amount(o.used_percent)) };
  if (amount(o.resets_at)) w.resets_at = amount(o.resets_at);
  if (amount(o.window_ms)) w.window_ms = amount(o.window_ms);
  return w;
}

function usageAccount(o: Obj): UsageAccount {
  const a: UsageAccount = { id: short(o.id, 300), provider: provider(o.provider), name: short(o.name), connected: o.connected === true, windows: list(o.windows, 12).map(usageWindow) };
  if (short(o.detail, 200)) a.detail = short(o.detail, 200);
  if (finite(o.balance_cents)) a.balance_cents = o.balance_cents;
  if (short(o.balance_currency, 8)) a.balance_currency = short(o.balance_currency, 8);
  if (CREDIT.includes(o.credit_status as CreditStatus)) a.credit_status = o.credit_status as CreditStatus;
  if (amount(o.fetched_at)) a.fetched_at = amount(o.fetched_at);
  return a;
}

/** Null when this isn't an answer at all, so it can't replace what is cached. */
export function usageAccounts(v: unknown): UsageAccounts | null {
  const o = obj(v);
  if (!Array.isArray(o.accounts)) return null;
  const seen = new Set<string>();
  return { fetched_at: amount(o.fetched_at), accounts: list(o.accounts, 40).map(usageAccount).filter((a) => !!a.id && !seen.has(a.id) && !!seen.add(a.id)) };
}

const spent = (o: Obj): UsageAmount => ({ tokens: amount(o.tokens), usd: amount(o.usd) });

function usageBucket(o: Obj): UsageBucket {
  const by: UsageBucket["by_provider"] = {};
  for (const [k, v] of Object.entries(obj(o.by_provider))) {
    const id = provider(k);
    const part = spent(obj(v));
    const held = by[id];
    by[id] = held ? { tokens: held.tokens + part.tokens, usd: held.usd + part.usd } : part;
  }
  return { at: amount(o.at), ...spent(o), by_provider: by };
}

function usageGroup(o: Obj, fallback: UsageProvider = "other"): UsageGroup {
  return { id: short(o.id, 600), name: short(o.name, 200), provider: provider(o.provider, fallback), ...spent(o), server_tokens: amount(o.server_tokens), priced: o.priced === true };
}

function usageReport(o: Obj, range: UsageRange): UsageReport {
  const m = obj(o.mix);
  const r: UsageReport = {
    range,
    ...spent(o),
    buckets: list(o.buckets, 200).map(usageBucket).sort((a, b) => a.at - b.at),
    providers: list(o.providers, 20).map((g) => {
      const p = usageGroup(g);
      return { ...p, models: list(g.models, 100).map((x) => usageGroup(x, p.provider)) };
    }),
    projects: list(o.projects, 200).map((g) => usageGroup(g)),
    mix: { input: amount(m.input), cached: amount(m.cached), output: amount(m.output), saved_usd: amount(m.saved_usd) },
    unpriced_tokens: amount(o.unpriced_tokens),
    chats: Math.floor(amount(o.chats)),
  };
  if (finite(o.avg_turn_ms) && o.avg_turn_ms >= 0) r.avg_turn_ms = o.avg_turn_ms;
  return r;
}

export function usageHistory(v: unknown): UsageHistory | null {
  const o = obj(v);
  if (!Array.isArray(o.reports)) return null;
  const rows = list(o.reports, 12);
  const reports = USAGE_RANGES.flatMap((range) => {
    const r = rows.find((x) => x.range === range);
    return r ? [usageReport(r, range)] : [];
  });
  return { generated_at: amount(o.generated_at), reports };
}
