import {
  allowanceKind,
  formatForecastWhen,
  formatResetWhen,
  windowTimeline,
  type AccountForecast,
  type ForecastHeadline,
} from "../lib/account-forecast";
import { formatAccountBalance } from "../lib/account-usage";
import { USAGE_PROVIDER_COLORS } from "../lib/usage-report";
import { ProviderAccessNote } from "./ProviderAccessNote";
import { Symbol } from "./Symbol";

const DAY = 24 * 60 * 60 * 1000;
const columns = "grid grid-cols-1 gap-x-12 gap-y-8 @xl:grid-cols-2";

export function forecastKey(row: AccountForecast): string {
  return `${row.account.slot}:${row.window?.id ?? "none"}`;
}

export function runsOutEarly(row: AccountForecast): boolean {
  const reset = row.window?.resetsAt;
  return row.runsOut != null && reset != null && row.runsOut.atMs < reset;
}

/** The limits closest to trouble first. */
export function urgentLimits(rows: readonly AccountForecast[]): AccountForecast[] {
  return rows
    .filter((row) => row.window != null)
    .sort(
      (a, b) =>
        Number(runsOutEarly(b)) - Number(runsOutEarly(a)) ||
        (runsOutEarly(a) ? (a.runsOut?.atMs ?? 0) - (b.runsOut?.atMs ?? 0) : b.usedPercent - a.usedPercent),
    );
}

/** The most urgent limit of each account, then the rest. */
export function spreadLimits(rows: readonly AccountForecast[]): AccountForecast[] {
  const seen = new Set<string>();
  const first: AccountForecast[] = [];
  const rest: AccountForecast[] = [];
  for (const row of urgentLimits(rows)) {
    (seen.has(row.account.slot) ? rest : first).push(row);
    seen.add(row.account.slot);
  }
  return [...first, ...rest];
}

export function forecastTitle(headline: ForecastHeadline): string {
  if (headline.count <= 0) return "No account runs out before reset";
  if (headline.count === 1) return "1 account runs out before reset";
  return `${headline.count} accounts run out before reset`;
}

export function AccountForecastView({
  rows,
  headline,
  nowMs,
  checking = false,
}: {
  rows: AccountForecast[];
  headline: ForecastHeadline;
  nowMs: number;
  checking?: boolean;
}) {
  const plans = urgentLimits(rows);
  const others = rows.filter((row) => !row.window && !row.account.reconnect);
  const offline = rows.filter((row) => row.account.reconnect);
  const first = headline.first;
  return (
    <div className="@container grid gap-8">
      <header className="relative flex items-start gap-3">
        {checking ? (
          <p className="m-0 flex-1 text-[12px] text-muted">Checking signed-in accounts…</p>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <h3 className="m-0 flex items-center gap-2 text-[18px] font-semibold tracking-tight text-ink">
                <Symbol
                  name={first ? "exclamationmark.triangle" : plans.length ? "checkmark" : "gauge.medium"}
                  className={`size-4 shrink-0 ${first ? "text-warn" : plans.length ? "text-ok" : "text-muted"}`}
                />
                {plans.length ? forecastTitle(headline) : "No plan limits to track"}
              </h3>
              <p className="mt-0.5 mb-0 text-[12px] text-muted">
                {first?.runsOut
                  ? `${first.account.name} runs out ${headline.count > 1 ? "first, " : ""}${formatForecastWhen(first.runsOut.atMs, nowMs)}. Assumes the current pace holds.`
                  : plans.length
                    ? "Assumes the current pace holds."
                    : "Limits show up here when you sign in with a plan."}
              </p>
            </div>
          </>
        )}
        <ProviderAccessNote />
      </header>
      {checking ? null : (
        <>
          {plans.length ? (
            <div className="grid gap-7">
              <div className={columns}>
                {plans.map((row) => (
                  <PlanLimit key={forecastKey(row)} row={row} nowMs={nowMs} />
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted" aria-hidden>
                <span className="flex items-center gap-1.5">
                  <span className="h-1.5 w-3 rounded-full bg-ink/80" /> Used
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-1.5 w-3 rounded-full bg-ink/25" /> Expected by reset
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-3 w-0.5 rounded-full bg-ink" /> Time passed in the window
                </span>
              </div>
            </div>
          ) : null}
          {others.length ? (
            <div className={columns}>
              {others.map((row) => {
                const summary = rowSummary(row, nowMs);
                return (
                  <div key={forecastKey(row)} className="flex min-w-0 items-center gap-3">
                    <Logo row={row} />
                    <AccountName row={row} />
                    <span className="ml-auto shrink-0 text-right">
                      <span className="block text-[13px] font-medium text-ink tabular-nums">{summary.title}</span>
                      <span className="block text-[11px] text-muted">{summary.detail}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}
          {offline.length ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-muted">
              <span>Not connected</span>
              {offline.map((row) => (
                <span key={forecastKey(row)} className="flex items-center gap-1.5 opacity-70" title="Sign in to see the plan">
                  <Symbol name={row.account.logo} className="size-3.5" />
                  {row.account.name}
                </span>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function PlanLimit({ row, nowMs }: { row: AccountForecast; nowMs: number }) {
  const summary = rowSummary(row, nowMs);
  const early = runsOutEarly(row) || row.usedPercent >= 100;
  return (
    <div className="grid min-w-0 content-between gap-4">
      <div className="flex items-center gap-3">
        <Logo row={row} />
        <AccountName row={row} />
        <span className="ml-auto shrink-0 text-[22px] leading-none font-semibold tracking-tight tabular-nums">
          {Math.round(row.usedPercent)}%<span className="ml-1 text-[12px] font-normal tracking-normal text-muted">used</span>
        </span>
      </div>
      <div className="grid gap-2.5">
        <LimitMeter row={row} nowMs={nowMs} />
        <div className="flex items-baseline justify-between gap-3 text-[12px]">
          <span className={`truncate font-medium ${early ? "text-warn" : "text-ink/85"}`}>{summary.title}</span>
          <span className="shrink-0 text-[11px] tabular-nums text-muted">{summary.detail}</span>
        </div>
      </div>
    </div>
  );
}

/** Short version of a plan for the overview. */
export function LimitRow({ row, nowMs }: { row: AccountForecast; nowMs: number }) {
  const early = runsOutEarly(row);
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center gap-2 text-[12px]">
        <span className="shrink-0" style={{ color: USAGE_PROVIDER_COLORS[row.account.id] }}>
          <Symbol name={row.account.logo} colored className="block size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-ink">{row.account.name}</span>
        <span className="shrink-0 tabular-nums text-muted">{Math.round(row.usedPercent)}%</span>
      </div>
      <LimitMeter row={row} nowMs={nowMs} thin />
      <div className={`text-[11px] ${early ? "text-warn" : "text-muted"}`}>{rowSummary(row, nowMs)[early ? "title" : "detail"]}</div>
    </div>
  );
}

/**
 * One bar for the allowance and its clock. Solid is spent, faint is where this
 * pace ends at reset, and the marker is how much of the window has passed.
 */
function LimitMeter({ row, nowMs, thin = false }: { row: AccountForecast; nowMs: number; thin?: boolean }) {
  const used = Math.max(0, Math.min(100, row.usedPercent));
  const color = USAGE_PROVIDER_COLORS[row.account.id];
  const timeline = row.window ? windowTimeline(row.window, row.usedPercent, nowMs) : null;
  const projected = row.window?.resetsAt != null ? atReset(row, row.window.resetsAt, nowMs) : used;
  return (
    <div
      className={`relative ${thin ? "h-1.5" : "h-2"}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(used)}
      aria-label={`${Math.round(used)}% of this allowance is used`}
    >
      <div className="absolute inset-0 overflow-hidden rounded-full bg-wash-strong">
        <div className="absolute inset-y-0 left-0 rounded-full opacity-30" style={{ width: `${projected}%`, background: color }} />
        <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${used}%`, background: color }} />
      </div>
      {timeline && !thin ? (
        <div
          className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-ink ring-2 ring-canvas"
          style={{ left: `${timeline.now * 100}%` }}
          title={`${Math.round(timeline.now * 100)}% of this window has passed`}
        />
      ) : null}
    </div>
  );
}

function atReset(row: AccountForecast, reset: number, nowMs: number): number {
  return Math.max(row.usedPercent, Math.min(100, row.usedPercent + row.pacePerDay * ((reset - nowMs) / DAY)));
}

function Logo({ row }: { row: AccountForecast }) {
  return (
    <span
      className="flex shrink-0 items-center justify-center"
      style={{ color: USAGE_PROVIDER_COLORS[row.account.id] }}
    >
      <Symbol name={row.account.logo} colored className="size-4" />
    </span>
  );
}

function AccountName({ row }: { row: AccountForecast }) {
  const detail = row.account.detail && !GENERIC_DETAIL.has(row.account.detail) ? row.account.detail : "";
  return (
    <span className="min-w-0">
      <span className="block truncate text-[13px] font-medium text-ink">{row.account.name}</span>
      {detail ? <span className="block truncate text-[11px] text-muted" title={detail}>{detail}</span> : null}
    </span>
  );
}

function rowSummary(row: AccountForecast, nowMs: number): { title: string; detail: string } {
  const kind = allowanceKind(row.account);
  if (kind === "reconnect") return { title: "Reconnect", detail: "Sign in to see the plan" };
  if (kind === "api") return { title: "API", detail: "No session limit" };
  if (kind === "credits") {
    const balance = formatAccountBalance(row.account.balanceCents, row.account.balanceCurrency ?? "USD");
    if (balance) return { title: balance, detail: "Credits left" };
    if (row.account.creditStatus === "exhausted") return { title: "Used up", detail: "Credits" };
    return { title: "Available", detail: "Credits" };
  }
  if (kind === "unknown") {
    return row.account.detail && !GENERIC_DETAIL.has(row.account.detail)
      ? { title: "Usage plan", detail: "Allowance not reported" }
      : { title: "No allowance", detail: "Nothing reported" };
  }
  const reset = row.window?.resetsAt;
  if (row.runsOut && reset != null && row.runsOut.atMs < reset) {
    return {
      title: row.usedPercent >= 100 ? "Limit reached" : `Runs out ${formatForecastWhen(row.runsOut.atMs, nowMs)}`,
      detail: formatResetWhen(reset, nowMs),
    };
  }
  if (reset != null) {
    return {
      title: `~${Math.round(atReset(row, reset, nowMs))}% at reset`,
      detail: formatResetWhen(reset, nowMs),
    };
  }
  if (row.usedPercent >= 100) return { title: "Limit reached", detail: "Usage plan" };
  if (row.account.id === "anthropic" && row.usedPercent <= 0 && row.window?.windowMs != null) {
    return { title: "Full allowance", detail: "No reset scheduled" };
  }
  return { title: `${Math.round(row.usedPercent)}% used`, detail: "Usage plan" };
}

const GENERIC_DETAIL = new Set(["GPT", "Grok", "Claude", "MiniMax", "OpenAI", "DeepSeek"]);
