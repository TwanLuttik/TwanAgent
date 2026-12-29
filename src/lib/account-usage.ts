export type AccountUsageWindow = {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
};

export type AccountUsage = {
  provider: string;
  connected: boolean;
  label: string;
  windows: AccountUsageWindow[];
  /** Remaining prepaid balance in cents. Absent when the login cannot read one. */
  balanceCents: number | null;
  balanceCurrency: string | null;
  /** `available` or `exhausted` when a prepaid org has no dollar balance. `api` has no session window. */
  creditStatus: "available" | "exhausted" | "api" | null;
  /** When this snapshot was fetched. Absent on a cached row that predates it. */
  fetchedAt: string | null;
  /** Which login this row is. Absent on the single provider snapshot. */
  accountId: string | null;
};

/** A cached snapshot older than this is not painted. The live fetch still runs. */
export const ACCOUNT_USAGE_MAX_AGE_MS = 15 * 60 * 1000;

export function accountUsageIsFresh(usage: AccountUsage, nowMs = Date.now()): boolean {
  if (!usage.fetchedAt) return true;
  const at = Date.parse(usage.fetchedAt);
  if (!Number.isFinite(at)) return true;
  return nowMs - at <= ACCOUNT_USAGE_MAX_AGE_MS;
}

/** 0–100, or null when the payload has no usable number. */
export function accountUsedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(100, value);
}

export function parseAccountUsageWindow(raw: unknown): AccountUsageWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const used = accountUsedPercent(row.used_percent ?? row.usedPercent);
  if (used == null) return null;
  const id = String(row.id ?? "").trim();
  const label = String(row.label ?? "").trim();
  if (!id || !label) return null;
  const resets = row.resets_at ?? row.resetsAt;
  return {
    id,
    label,
    usedPercent: used,
    resetsAt: typeof resets === "string" && resets.trim() ? resets : null,
  };
}

export function parseAccountUsage(raw: unknown): AccountUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const windows = Array.isArray(row.windows)
    ? row.windows.flatMap((item) => {
        const parsed = parseAccountUsageWindow(item);
        return parsed ? [parsed] : [];
      })
    : [];
  const cents = row.balance_cents ?? row.balanceCents;
  const currency = row.balance_currency ?? row.balanceCurrency;
  const credit = row.credit_status ?? row.creditStatus;
  const fetched = row.fetched_at ?? row.fetchedAt;
  const accountId = row.account_id ?? row.accountId;
  return {
    provider: String(row.provider ?? "anthropic"),
    connected: row.connected === true,
    label: String(row.label ?? "Claude").trim() || "Claude",
    windows,
    balanceCents: typeof cents === "number" && Number.isFinite(cents) && cents >= 0 ? Math.floor(cents) : null,
    balanceCurrency: typeof currency === "string" && currency.trim() ? currency.trim() : null,
    creditStatus: credit === "available" || credit === "exhausted" || credit === "api" ? credit : null,
    fetchedAt: typeof fetched === "string" && fetched.trim() ? fetched.trim() : null,
    accountId: typeof accountId === "string" && accountId.trim() ? accountId.trim() : null,
  };
}

export type AccountUsageMeter = {
  /** 0–100 already spent. Null when this is a credit balance, not a window. */
  used: number | null;
  label: string;
};

/**
 * The tightest window, or the credit balance when the login has no window.
 * Empty when nothing has been stored yet.
 */
export function accountUsageMeter(usage: AccountUsage | null | undefined, remaining: boolean): AccountUsageMeter | null {
  if (!usage?.connected) return null;
  if (usage.windows.length > 0) {
    const window = usage.windows.reduce((best, next) => {
      if (remaining) return next.usedPercent < best.usedPercent ? next : best;
      return next.usedPercent > best.usedPercent ? next : best;
    });
    const raw = remaining ? 100 - window.usedPercent : window.usedPercent;
    const used = Math.max(0, Math.min(100, raw));
    const pct = formatAccountUsed(used);
    const label = usage.windows.length > 1 ? `${window.label} ${pct}` : pct;
    return { used, label };
  }
  const amount = formatAccountBalance(usage.balanceCents, usage.balanceCurrency ?? "USD");
  if (amount) return { used: null, label: `${amount} left` };
  if (usage.creditStatus === "api") return { used: null, label: "No cap" };
  if (usage.creditStatus === "available") return { used: null, label: "Credits" };
  if (usage.creditStatus === "exhausted") return { used: null, label: "Used up" };
  return null;
}

/** "$12.50" from cents. Empty when there is no balance. */
export function formatAccountBalance(cents: number | null, currency = "USD"): string {
  if (cents == null || !Number.isFinite(cents) || cents < 0) return "";
  const amount = Math.floor(cents) / 100;
  const code = currency.trim().toUpperCase() || "USD";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: code }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
}

/** "42%" for a window, without a trailing decimal when the number is whole. */
export function formatAccountUsed(percent: number): string {
  const value = Math.max(0, Math.min(100, percent));
  const rounded = value >= 10 || Number.isInteger(value) ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded}%`;
}

/**
 * One line for the sidebar when account usage is minimized.
 * With several windows, this is the tightest one: least remaining, or most used.
 */
export function accountUsageMiniSummary(
  usage: AccountUsage,
  remaining: boolean,
  nowMs = Date.now(),
): string {
  if (usage.windows.length === 0) {
    const amount = formatAccountBalance(usage.balanceCents, usage.balanceCurrency ?? "USD");
    if (amount) return `${amount} left`;
    if (usage.creditStatus === "api") return "No cap";
    if (usage.creditStatus === "available") return "Credits";
    if (usage.creditStatus === "exhausted") return "Used up";
    return "";
  }
  const window = usage.windows.reduce((best, next) => {
    if (remaining) return next.usedPercent < best.usedPercent ? next : best;
    return next.usedPercent > best.usedPercent ? next : best;
  });
  const reset = formatAccountReset(window.resetsAt, nowMs);
  const head = usage.windows.length > 1 ? `${window.label} ` : "";
  const left = remaining ? " left" : "";
  return `${head}${formatAccountUsed(window.usedPercent)}${left}${reset ? ` · ${reset}` : ""}`;
}

/** Short reset hint. Empty when the timestamp is missing or unreadable. */
export function formatAccountReset(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const numeric = /^[0-9]{10,13}$/.test(iso) ? Number(iso) : NaN;
  const at = Number.isFinite(numeric) ? (numeric < 10_000_000_000 ? numeric * 1000 : numeric) : Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - nowMs;
  if (delta <= 0) return "reset";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}
