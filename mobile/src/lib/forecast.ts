// Run-out forecasts, with the pace logic of the desktop's src/lib/account-forecast.ts.
import type { UsageAccount, UsageWindow } from "../protocol/types.ts";
import { formatBalance, hhmm, MONTHS, PROVIDER_NAMES, WEEKDAYS } from "./usage.ts";

const HOUR = 3600000;
const DAY = 24 * HOUR;
/** A window that just opened still gets a pace, so a burst cannot divide by nothing. */
const MIN_ELAPSED = 15 * 60000;
const GENERIC = new Set(["GPT", "Grok", "Claude", "MiniMax", "OpenAI", "DeepSeek"]);

export type Limit = {
  id: string;
  label: string;
  used: number;
  /** Percent expected by the reset at this pace. */
  projected: number;
  /** 0–1 of the window that has passed, or null when its length is unknown. */
  passed: number | null;
  resetsAt: number | null;
  /** When this pace reaches 100%, if that comes before the reset. */
  runsOut: number | null;
  /** The reset passed after this reading. */
  reset: boolean;
  warn: boolean;
  title: string;
  detail: string;
};

export type AccountKind = "reconnect" | "plan" | "credits" | "api" | "unknown";
export type AccountView = { account: UsageAccount; kind: AccountKind; name: string; detail: string; limits: Limit[]; title: string; note: string; warn: boolean };

const clamp = (v: number, max = 100) => Math.max(0, Math.min(max, v));

/** A known label wins. Otherwise the reset is one window away, which is only a guess. */
export function windowLength(w: UsageWindow, at: number): number | null {
  if (w.window_ms) return w.window_ms;
  if (w.id.startsWith("seven_day_") || w.id.startsWith("weekly_scoped")) return 7 * DAY;
  const text = w.label.trim().toLowerCase();
  const hours = /^(\d+(?:\.\d+)?)\s*h$/.exec(text);
  if (hours && Number(hours[1]) > 0) return Math.round(Number(hours[1]) * HOUR);
  if (text === "week" || text === "7d" || text.endsWith(" week")) return 7 * DAY;
  if (text === "day" || text.endsWith(" day")) return DAY;
  return w.resets_at && w.resets_at > at ? w.resets_at - at : null;
}

/** Percent of the allowance spent per millisecond since the window opened. */
export function pacePerMs(used: number, resetsAt: number | null, length: number | null, at: number): number {
  if (used <= 0) return 0;
  const opened = resetsAt !== null && length !== null ? resetsAt - length : at - (length ?? DAY);
  return used / Math.max(MIN_ELAPSED, at - opened);
}

export function whenLabel(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now).setHours(0, 0, 0, 0);
  if (at >= today && at < today + DAY) return hhmm(at);
  if (at - now < 6 * DAY && at >= today - 6 * DAY) return `${WEEKDAYS[d.getDay()]} ${hhmm(at)}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm(at)}`;
}

export function untilLabel(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

const limitLabel = (w: UsageWindow) => w.label.trim() || "Limit";

/** `read` is when the percent was measured. The pace comes from then, so an old reading doesn't slow down by itself. */
export function forecast(w: UsageWindow, now: number, read = now): Limit {
  const at = Math.min(read, now);
  const resetsAt = w.resets_at ?? null;
  const base = { id: w.id, label: limitLabel(w), resetsAt };
  if (resetsAt !== null && resetsAt <= now) return { ...base, used: 0, projected: 0, passed: null, runsOut: null, reset: true, warn: false, title: "Full allowance again", detail: `Reset ${whenLabel(resetsAt, now)}` };

  const used = clamp(w.used_percent);
  const length = windowLength(w, at);
  const perMs = pacePerMs(used, resetsAt, length, at);
  const out = used >= 100 ? at : perMs > 0 ? at + (100 - used) / perMs : null;
  const early = out !== null && resetsAt !== null && out < resetsAt;
  const projected = resetsAt !== null ? Math.max(used, clamp(used + perMs * (resetsAt - at))) : used;
  const passed = resetsAt !== null && length ? clamp((now - (resetsAt - length)) / length, 1) : null;
  const detail = resetsAt === null ? "" : resetsAt - now < DAY ? `Resets in ${untilLabel(resetsAt - now)}` : `Resets ${whenLabel(resetsAt, now)}`;
  let title: string;
  if (used >= 100) title = "Limit reached";
  else if (early) title = out! <= now ? "Likely used up by now" : `Runs out ${out! - now < DAY ? `in ${untilLabel(out! - now)}` : whenLabel(out!, now)}`;
  else if (resetsAt !== null) title = `~${Math.round(projected)}% at reset`;
  else title = used <= 0 && length !== null ? "Full allowance" : "No reset scheduled";
  return { ...base, used, projected, passed, runsOut: early ? out : null, reset: false, warn: early || used >= 100, title, detail };
}

export function accountKind(a: UsageAccount): AccountKind {
  if (!a.connected) return "reconnect";
  if (a.windows.length) return "plan";
  if (a.credit_status === "api") return "api";
  if (a.balance_cents !== undefined || a.credit_status) return "credits";
  return "unknown";
}

function credits(a: UsageAccount): { title: string; note: string; warn: boolean } | null {
  const balance = formatBalance(a.balance_cents, a.balance_currency);
  if (balance) return { title: balance, note: "Credits left", warn: a.credit_status === "exhausted" || (a.balance_cents ?? 0) < 1 };
  if (a.credit_status === "exhausted") return { title: "Used up", note: "Credits", warn: true };
  if (a.credit_status === "api") return { title: "API", note: "No session limit", warn: false };
  if (a.credit_status === "available") return { title: "Available", note: "Credits", warn: false };
  return a.balance_cents !== undefined ? { title: "Used up", note: "Credits", warn: true } : null;
}

export function accountView(a: UsageAccount, now: number, read = now): AccountView {
  const kind = accountKind(a);
  const name = a.name || PROVIDER_NAMES[a.provider];
  const detail = a.detail && a.detail !== name && !GENERIC.has(a.detail) ? a.detail : "";
  const base = { account: a, kind, name, detail, limits: [] as Limit[], title: "", note: "", warn: false };
  if (kind === "reconnect") return { ...base, title: "Reconnect", note: "Sign in again on your computer", warn: true };
  if (kind === "plan") {
    // Grok reports an empty prepaid balance beside its plan. Only credits that are there are worth showing.
    const extra = (a.balance_cents ?? 0) >= 1 ? credits(a) : null;
    return { ...base, ...extra, limits: a.windows.map((w) => forecast(w, now, a.fetched_at || read)) };
  }
  return { ...base, ...(credits(a) ?? { title: "—", note: "Allowance not reported", warn: false }) };
}

/** Plans first, then credits, then logins to reconnect. Otherwise the desktop's order. */
export function accountViews(accounts: UsageAccount[], now: number, read = now): AccountView[] {
  const rank = (v: AccountView) => (v.kind === "plan" ? 0 : v.kind === "reconnect" ? 2 : 1);
  return accounts.map((a) => accountView(a, now, read)).sort((a, b) => rank(a) - rank(b));
}

export type Headline = { plans: number; count: number; title: string; text: string };

export function headline(views: AccountView[], now: number): Headline {
  const plans = views.filter((v) => v.kind === "plan");
  const soon = plans.flatMap((v) => v.limits.filter((l) => l.runsOut !== null).map((l) => ({ v, l }))).sort((a, b) => a.l.runsOut! - b.l.runsOut!);
  // Two limits of one login are still one account.
  const count = new Set(soon.map((x) => x.v.account.id)).size;
  if (!plans.length) return { plans: 0, count, title: "No plan limits to track", text: "Limits show up here when you sign in with a plan." };
  if (!count) return { plans: plans.length, count, title: "No account runs out before reset", text: "Assumes the current pace holds." };
  const { v, l } = soon[0];
  const who = v.limits.length > 1 ? `${v.name} ${l.label}` : v.name;
  const what = l.used >= 100 ? "has reached its limit" : l.runsOut! <= now ? "has likely run out" : `runs out ${count > 1 ? "first, " : ""}${whenLabel(l.runsOut!, now)}`;
  return { plans: plans.length, count, title: `${count} ${count === 1 ? "account runs" : "accounts run"} out before reset`, text: `${who} ${what}. Assumes the current pace holds.` };
}
