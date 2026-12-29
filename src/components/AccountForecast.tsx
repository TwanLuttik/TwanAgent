import {
  allowanceKind,
  formatForecastWhen,
  formatResetWhen,
  timelineSlices,
  windowTimeline,
  type AccountForecast,
  type ForecastHeadline,
} from "../lib/account-forecast";
import { formatAccountBalance } from "../lib/account-usage";
import { ProviderAccessNote } from "./ProviderAccessNote";
import { Symbol } from "./Symbol";
import { UsageSlots } from "./UsageSlots";

const DAY = 24 * 60 * 60 * 1000;

export function AccountForecastView({
  rows,
  headline,
  nowMs,
}: {
  rows: AccountForecast[];
  headline: ForecastHeadline;
  nowMs: number;
}) {
  return (
    <section className="min-w-0">
      <header className="relative mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-[18px] font-semibold tracking-tight text-ink">{headlineTitle(headline)}</h2>
          <p className="mt-1 mb-0 text-[12px] text-muted">{headlineDetail(headline, nowMs)}</p>
        </div>
        <ProviderAccessNote />
      </header>
      <div className="grid gap-0.5">
        {rows.map((row) => (
          <ForecastRow key={`${row.account.slot}:${row.window?.id ?? "none"}`} row={row} nowMs={nowMs} />
        ))}
      </div>
    </section>
  );
}

function headlineTitle(headline: ForecastHeadline): string {
  if (headline.count <= 0) return "No account runs out before reset";
  if (headline.count === 1) return "1 account runs out before reset";
  return `${headline.count} accounts run out before reset`;
}

function headlineDetail(headline: ForecastHeadline, nowMs: number): string {
  const first = headline.first;
  if (!first?.runsOut) return "Assumes the current pace holds.";
  return `${first.account.name} first, ${formatForecastWhen(first.runsOut.atMs, nowMs)}`;
}

const BAR_COLOR: Record<string, string> = {
  xai: "var(--usage-xai)",
  anthropic: "#d97757",
  minimax: "#e21680",
  openai: "#10a37f",
};

function ForecastRow({ row, nowMs }: { row: AccountForecast; nowMs: number }) {
  const summary = rowSummary(row, nowMs);
  const color = BAR_COLOR[row.account.id] ?? "var(--color-ink)";
  const timeline = row.window ? windowTimeline(row.window, row.usedPercent, nowMs) : null;
  const slices = timeline ? timelineSlices(timeline.openedAt, timeline.resetsAt) : [];
  return (
    <div className="px-1 py-3">
      <div className="flex items-center gap-2">
        <Symbol name={row.account.logo} colored className="size-4 shrink-0 text-muted" />
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-medium text-ink">{row.account.name}</span>
          {row.account.detail ? <span className="block truncate text-[11px] text-muted">{row.account.detail}</span> : null}
        </span>
        <span className="ml-auto min-w-0 text-right">
          <span className="block truncate text-[12px] font-medium text-ink">{summary.title}</span>
          <span className="block truncate text-[11px] text-muted">{summary.detail}</span>
        </span>
      </div>
      {timeline ? (
        <>
          <AllowanceMeter used={row.usedPercent} color={color} />
          <UsageSlots slices={slices} now={timeline.now} />
        </>
      ) : null}
    </div>
  );
}

/** How much of this window is already spent. The slots below are only the clock. */
function AllowanceMeter({ used, color }: { used: number; color: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(used)));
  return (
    <div className="mt-2.5 flex items-center gap-2">
      <span
        className="relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-wash-strong"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={`${pct}% of this allowance is used`}
      >
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pct}%`, background: color }} />
      </span>
      <span className="shrink-0 text-[10px] tabular-nums text-muted">{pct}% used</span>
    </div>
  );
}

function rowSummary(row: AccountForecast, nowMs: number): { title: string; detail: string } {
  const kind = allowanceKind(row.account);
  if (kind === "reconnect") return { title: "Reconnect", detail: "Sign in to see the plan" };
  if (kind === "api") return { title: "API", detail: "No session limit" };
  if (kind === "credits") {
    const balance = formatAccountBalance(row.account.balanceCents, row.account.balanceCurrency ?? "USD");
    if (balance) return { title: "Credits", detail: `${balance} left` };
    if (row.account.creditStatus === "exhausted") return { title: "Credits", detail: "Used up" };
    return { title: "Credits", detail: "Available" };
  }
  if (kind === "unknown") {
    return row.account.detail && !GENERIC_DETAIL.has(row.account.detail)
      ? { title: "Usage plan", detail: "Allowance not reported" }
      : { title: "No allowance", detail: "Nothing reported" };
  }
  const reset = row.window?.resetsAt;
  if (row.runsOut && reset != null && row.runsOut.atMs < reset) {
    return {
      title: `Runs out ${formatForecastWhen(row.runsOut.atMs, nowMs)}`,
      detail: formatResetWhen(reset, nowMs),
    };
  }
  if (reset != null) {
    const atReset = Math.min(100, row.usedPercent + row.pacePerDay * ((reset - nowMs) / DAY));
    return {
      title: `~${Math.round(atReset)}% at reset`,
      detail: formatResetWhen(reset, nowMs),
    };
  }
  return { title: `${Math.round(row.usedPercent)}% used`, detail: "Usage plan" };
}

const GENERIC_DETAIL = new Set(["GPT", "Grok", "Claude", "MiniMax", "OpenAI", "DeepSeek"]);
