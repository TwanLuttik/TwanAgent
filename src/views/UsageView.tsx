import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccountForecastView } from "../components/AccountForecast";
import { Symbol } from "../components/Symbol";
import { menuSurfaceClass } from "../components/ui/styles";
import { UsageRhythm } from "../components/UsageRhythm";
import { accountFromUsage, forecastAccounts, forecastHeadline, historyPoints, type AccountUsageHistory } from "../lib/account-forecast";
import { formatTokenCount } from "../lib/context";
import { projectKey } from "../lib/core";
import { providerFor, providerProfile, type ProviderId } from "../lib/provider";
import { useAccountUsage } from "../lib/account-usage-store";
import {
  buildUsageSnapshot,
  estimateUsageCost,
  formatDuration,
  formatModelName,
  formatUsd,
  modelRate,
  buildUsageTrend,
  rangeStartMs,
  usageMix,
  usageShareLabel,
  type UsageEvent,
  type UsageModel,
  type UsageRange,
} from "../lib/usage";
import * as api from "../lib/tauri";

type BreakdownRow = {
  /** Stable key. A provider row uses the provider id. */
  model: string;
  name: string;
  mark: string;
  total: number;
  /** Tokens from turns recorded on this machine. */
  client: number;
  /** Tokens copied from a paired server. */
  server: number;
  usd: number;
  priced: boolean;
};

const RANGES: { id: UsageRange; label: string }[] = [
  { id: "24h", label: "24h" },
  { id: 7, label: "7d" },
  { id: 30, label: "30d" },
  { id: 90, label: "90d" },
];

const PROVIDER_COLOR: Record<string, string> = {
  xai: "var(--usage-xai)",
  anthropic: "#d97757",
  minimax: "#e21680",
  openai: "#10a37f",
  other: "#8d8d92",
};

export function UsageView({ onClose }: { onClose?: () => void } = {}) {
  const [range, setRange] = useState<UsageRange>(30);
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [events, setEvents] = useState<UsageEvent[]>([]);
  const [cloud, setCloud] = useState<api.ApiCloudUsageProject[]>([]);
  const [error, setError] = useState("");
  const [focusModel, setFocusModel] = useState<string | null>(null);

  useEffect(() => {
    if (!onClose) return;
    const close = onClose;
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let gone = false;
    // Accounts need a week of history for the pace bars. The token page filters
    // the same rows down to the selected range.
    const since = new Date(rangeStartMs(90)).toISOString();
    const load = () =>
      api
        .usageList(since)
        .then((rows) => {
          if (!gone) {
            setEvents(rows);
            setError("");
          }
        })
        .catch((e) => {
          if (!gone) setError(String(e));
        });
    // The server log lands in the same table, so the list is read again once it arrives.
    void api
      .usageSync()
      .then(() => load())
      .catch(() => undefined);
    void load();
    void api
      .usageCloud()
      .then((rows) => {
        if (!gone) setCloud(rows);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, []);

  const all = useMemo(() => buildUsageSnapshot(events, { range }), [events, range]);
  const snap = useMemo(
    () => buildUsageSnapshot(events, { range, workspacePath }),
    [events, range, workspacePath],
  );
  const trend = useMemo(
    () => buildUsageTrend(events, { range, workspacePath }),
    [events, range, workspacePath],
  );
  const cost = useMemo(
    () => estimateUsageCost(events, { range, workspacePath }),
    [events, range, workspacePath],
  );
  const share = shareOf(snap.models, cost);
  const mix = useMemo(
    () => usageMix(events, { range, workspacePath }),
    [events, range, workspacePath],
  );
  const branches = usageBranches(share);
  const cloudProjects = useMemo(
    () => (workspacePath ? cloud.filter((project) => projectKey(project.project_path) === projectKey(workspacePath)) : cloud),
    [cloud, workspacePath],
  );
  const cloudChats = cloudProjects.flatMap((project) => project.chats);
  const cloudTokens = cloudChats.reduce((sum, row) => sum + row.prompt_tokens, 0);
  const activeDays = trend.points.filter((point) => point.total > 0).length;
  const busiest = trend.points.reduce<(typeof trend.points)[number] | null>(
    (best, point) => (point.total > (best?.total ?? 0) ? point : best),
    null,
  );

  return (
    <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
      <div className="grid w-full max-w-[960px] gap-10">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[11px] font-medium tracking-[0.14em] text-muted uppercase">Usage</div>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
              <ProjectMenu
                projects={all.projects.map((project) => ({ path: project.path, name: project.name }))}
                value={workspacePath}
                onChange={setWorkspacePath}
              />
              <span className="text-[15px] text-muted">
                {range === "24h" ? "last 24 hours" : `last ${range} days`}
              </span>
            </div>
          </div>
          <Segmented label="Usage range" value={range} options={RANGES} onChange={setRange} />
        </header>

        {error ? <p className="m-0 text-[12px] text-err">{error}</p> : null}

        <UsageSummary
          spend={formatUsd(cost.usd)}
          tokens={formatTokenCount(snap.totals.total)}
          note={
            snap.totals.total <= 0
              ? "Nothing recorded in this range yet."
              : `${activeDays} ${range === "24h" ? "hours" : "days"} with usage${
                  snap.durationCount > 0 ? `, ${formatDuration(snap.avgDurationMs ?? 0)} a turn` : ""
                }. List price.`
          }
          cloud={
            cloudProjects.length > 0 && cloudChats.length > 0
              ? { value: formatTokenCount(cloudTokens), hint: cloudHint(cloudProjects.length, cloudChats.length) }
              : null
          }
          share={providerRows(share)}
          total={cost.usd}
        />

        <section>
          {snap.totals.total <= 0 ? (
            <p className="m-0 border-y border-line/50 py-10 text-center text-[12px] text-muted">
              Token usage shows up here after you send messages.
            </p>
          ) : (
            <UsageRhythm trend={trend} range={range} focusModel={focusModel} />
          )}
          {busiest && busiest.total > 0 && range !== "24h" ? (
            <p className="mt-3 mb-0 text-[12px] text-muted">
              Busiest day {busiest.label}, {formatTokenCount(busiest.total)} tokens
              {snap.totals.total > 0 ? ` · ${usageShareLabel(busiest.total, snap.totals.total)} of the range` : ""}.
            </p>
          ) : null}
        </section>

        <section className="grid grid-cols-2 gap-x-8 gap-y-4 border-y border-line/40 py-3 sm:grid-cols-4">
          <FlowCell label="Fresh input" value={formatTokenCount(mix.fresh)} hint="Billed at the full rate" />
          <FlowCell label="From cache" value={formatTokenCount(mix.cached)} hint={mix.savedUsd > 0 ? `${formatUsd(mix.savedUsd)} saved` : "No cache hits"} />
          <FlowCell label="Written out" value={formatTokenCount(mix.completion)} hint={outputShare(mix)} />
          <FlowCell
            label="Unpriced"
            value={cost.unpricedTokens > 0 ? formatTokenCount(cost.unpricedTokens) : "None"}
            hint={cost.unpricedTokens > 0 ? "No list price, left out of the estimate" : "Every token has a rate"}
          />
        </section>

        <section>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <h2 className="m-0 text-[13px] font-medium">Where it went</h2>
            <span className="text-[11px] text-muted">
              {branches.length} {branches.length === 1 ? "provider" : "providers"}
            </span>
          </div>
          {branches.length === 0 ? (
            <p className="m-0 py-3 text-[12px] text-muted">No model usage in this range.</p>
          ) : (
            <div>
              {branches.map((branch) => (
                <UsageBranchRow
                  key={branch.id}
                  branch={branch}
                  total={snap.totals.total}
                  focusModel={focusModel}
                  onEnter={setFocusModel}
                  onLeave={() => setFocusModel(null)}
                />
              ))}
            </div>
          )}
        </section>

        <section className="border-t border-line/40 pt-8">
          <AccountsPage events={events} />
        </section>
      </div>
    </div>
  );
}

function cloudHint(projects: number, chats: number): string {
  const projectLabel = `${projects} ${projects === 1 ? "project" : "projects"}`;
  return `${projectLabel} · ${chats} ${chats === 1 ? "chat" : "chats"} open, latest context`;
}

function outputShare(mix: ReturnType<typeof usageMix>): string {
  if (mix.total <= 0) return "Nothing written";
  return `${usageShareLabel(mix.completion, mix.total)} of tokens`;
}

function AccountsPage({ events }: { events: UsageEvent[] }) {
  const grok = useAccountUsage("xai");
  const claude = useAccountUsage("anthropic");
  const minimax = useAccountUsage("minimax");
  const openai = useAccountUsage("openai");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [history, setHistory] = useState<AccountUsageHistory[]>([]);
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    let gone = false;
    const load = () => {
      void api
        .accountUsageHistory()
        .then((rows) => {
          if (gone) return;
          setHistory(
            historyPoints(
              rows.map((row) => ({
                provider: row.provider,
                windowId: row.window_id,
                resetsAt: row.resets_at,
                usedPercent: row.used_percent,
                recordedAt: row.recorded_at,
              })),
            ),
          );
        })
        .catch(() => undefined);
    };
    load();
    const id = window.setInterval(load, 60_000);
    return () => {
      gone = true;
      window.clearInterval(id);
    };
  }, []);
  const rows = useMemo(() => {
    const accounts = [
      accountFromUsage("xai", grok.usage, nowMs),
      accountFromUsage("anthropic", claude.usage, nowMs),
      accountFromUsage("minimax", minimax.usage, nowMs),
      accountFromUsage("openai", openai.usage, nowMs),
    ];
    return accounts.flatMap((account) => forecastAccounts(account, events, nowMs));
  }, [claude.usage, events, grok.usage, minimax.usage, nowMs, openai.usage]);
  const headline = useMemo(() => forecastHeadline(rows, nowMs), [nowMs, rows]);
  const waiting =
    (grok.loading && !grok.usage) ||
    (claude.loading && !claude.usage) ||
    (minimax.loading && !minimax.usage) ||
    (openai.loading && !openai.usage);
  if (waiting && rows.every((row) => row.account.reconnect)) {
    return <p className="m-0 py-4 text-[12px] text-muted">Checking signed-in accounts…</p>;
  }
  return <AccountForecastView rows={rows} headline={headline} nowMs={nowMs} history={history} />;
}

/** Labels, figures, and the cost bar each sit on their own row so the baselines match. */
function UsageSummary({
  spend,
  tokens,
  note,
  cloud,
  share,
  total,
}: {
  spend: string;
  tokens: string;
  note: string;
  cloud: { value: string; hint: string } | null;
  share: BreakdownRow[];
  total: number;
}) {
  const parts = share.filter((row) => row.usd > 0);
  const priced = parts.length > 0 && total > 0;
  const end = cloud ? "sm:col-start-4" : "sm:col-start-3";
  return (
    <section
      className={`grid grid-cols-1 items-center gap-x-8 gap-y-1 ${
        cloud ? "sm:grid-cols-[auto_auto_auto_minmax(0,1fr)]" : "sm:grid-cols-[auto_auto_minmax(0,1fr)]"
      }`}
    >
      <div className="text-[12px] leading-4 text-muted sm:col-start-1 sm:row-start-1">Estimated spend</div>
      <div className="mt-1 text-[26px] leading-none font-semibold tracking-tight tabular-nums sm:col-start-1 sm:row-start-2 sm:mt-0">
        {spend}
      </div>
      <div className="mt-4 text-[12px] leading-4 text-muted sm:col-start-2 sm:row-start-1 sm:mt-0">Tokens</div>
      <div className="mt-1 text-[26px] leading-none font-semibold tracking-tight tabular-nums sm:col-start-2 sm:row-start-2 sm:mt-0">
        {tokens}
      </div>
      {cloud ? (
        <>
          <div className="mt-4 text-[12px] leading-4 text-muted sm:col-start-3 sm:row-start-1 sm:mt-0">Cloud context</div>
          <div
            className="mt-1 text-[26px] leading-none font-semibold tracking-tight tabular-nums sm:col-start-3 sm:row-start-2 sm:mt-0"
            title={cloud.hint}
          >
            {cloud.value}
          </div>
          <div className="mt-1 text-[12px] leading-4 text-muted/80 sm:col-start-3 sm:row-start-3 sm:mt-0 sm:self-baseline">
            {cloud.hint}
          </div>
        </>
      ) : null}
      <div className={`${end} sm:row-start-2 sm:self-center max-sm:mt-4`}>
        {priced ? (
          <SpendBar parts={parts} />
        ) : (
          <p className="m-0 text-[12px] leading-4 text-muted sm:text-right">No priced usage in this range.</p>
        )}
      </div>
      <p
        className={`m-0 mt-1 max-w-[36ch] text-[12px] leading-4 text-muted sm:col-span-2 sm:col-start-1 sm:row-start-3 sm:mt-0 sm:max-w-none sm:self-baseline ${
          cloud ? "" : "sm:whitespace-nowrap"
        }`}
      >
        {note}
      </p>
      {priced ? (
        <div className={`${end} sm:row-start-3 sm:self-baseline max-sm:mt-2`}>
          <SpendLegend parts={parts} />
        </div>
      ) : null}
    </section>
  );
}

function ProjectMenu({
  projects,
  value,
  onChange,
}: {
  projects: { path: string; name: string }[];
  value: string | null;
  onChange: (path: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const current = projects.find((project) => project.path === value);
  useEffect(() => {
    if (!open) return;
    function onPointer(ev: PointerEvent) {
      if (!root.current?.contains(ev.target as Node)) setOpen(false);
    }
    function onKey(ev: KeyboardEvent) {
      if (ev.key === "Escape") setOpen(false);
    }
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex items-center gap-1 text-[15px] font-medium text-ink hover:text-ink/80"
      >
        <span className="max-w-[16rem] truncate">{current?.name ?? "All projects"}</span>
        <svg viewBox="0 0 12 12" className={`size-3 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`} aria-hidden>
          <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open ? (
        <div
          role="listbox"
          aria-label="Project"
          className={`absolute top-full left-0 z-20 mt-1.5 max-h-72 w-max min-w-[14rem] max-w-[20rem] overflow-auto py-1 ${menuSurfaceClass}`}
        >
          <ProjectOption
            name="All projects"
            selected={value == null}
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
          />
          {projects.map((project) => (
            <ProjectOption
              key={project.path}
              name={project.name}
              selected={project.path === value}
              onClick={() => {
                onChange(project.path);
                setOpen(false);
              }}
            />
          ))}
          {projects.length === 0 ? <div className="px-3 py-1.5 text-[12px] text-muted">No projects in this range</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function ProjectOption({ name, selected, onClick }: { name: string; selected: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onClick}
      className={`block w-full truncate px-3 py-1.5 text-left text-[13px] ${
        selected ? "text-ink" : "text-ink/80 hover:bg-wash hover:text-ink"
      }`}
    >
      {name}
    </button>
  );
}

function SpendBar({ parts }: { parts: BreakdownRow[] }) {
  return (
    <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full">
      {parts.map((row) => (
        <div
          key={row.model}
          title={`${row.name} ${formatUsd(row.usd)}`}
          className="min-w-0.5"
          style={{
            flexGrow: row.usd,
            flexBasis: 0,
            background: PROVIDER_COLOR[row.model] ?? PROVIDER_COLOR.other,
          }}
        />
      ))}
    </div>
  );
}

function SpendLegend({ parts }: { parts: BreakdownRow[] }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {parts.map((row) => (
        <span key={row.model} className="flex items-center gap-1.5 text-[12px] leading-4">
          <span className="size-1.5 rounded-full" style={{ background: PROVIDER_COLOR[row.model] ?? PROVIDER_COLOR.other }} />
          <span className="text-muted">{row.name}</span>
          <span className="tabular-nums">{formatUsd(row.usd)}</span>
        </span>
      ))}
    </div>
  );
}

function FlowCell({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div>
      <div className="text-[11px] text-muted">{label}</div>
      <div className="mt-1 text-[18px] leading-none font-medium tabular-nums">{value}</div>
      <div className="mt-1.5 text-[11px] text-muted/80">{hint}</div>
    </div>
  );
}

type UsageBranch = {
  id: ProviderId | "other";
  name: string;
  mark: string;
  total: number;
  server: number;
  usd: number;
  priced: boolean;
  children: BreakdownRow[];
};

function branchId(model: string): ProviderId | "other" {
  const provider = providerFor(model);
  if (provider === "xai" && !model.trim().toLowerCase().startsWith("grok")) return "other";
  return provider;
}

/** Providers as parents, models as children, largest first. */
function usageBranches(rows: BreakdownRow[]): UsageBranch[] {
  const groups = new Map<string, UsageBranch>();
  for (const row of rows) {
    const id = branchId(row.model);
    const prev = groups.get(id);
    if (prev) {
      prev.total += row.total;
      prev.server += row.server;
      prev.usd += row.usd;
      prev.priced = prev.priced || row.priced;
      prev.children.push(row);
      continue;
    }
    groups.set(id, {
      id,
      name: id === "other" ? "Other" : PROVIDER_NAMES[id],
      mark: row.mark,
      total: row.total,
      server: row.server,
      usd: row.usd,
      priced: row.priced,
      children: [row],
    });
  }
  return [...groups.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

function UsageBranchRow({
  branch,
  total,
  focusModel,
  onEnter,
  onLeave,
}: {
  branch: UsageBranch;
  total: number;
  focusModel: string | null;
  onEnter: (model: string) => void;
  onLeave: () => void;
}) {
  const dimParent = focusModel != null && branch.children.every((row) => row.model !== focusModel);
  return (
    <div className={`py-2 transition-opacity first:pt-0 last:pb-0 ${dimParent ? "opacity-35" : ""}`}>
      <UsageLine
        name={
          <span className="flex min-w-0 items-center gap-2">
            <ProviderMark model={branch.mark} />
            <span className="min-w-0 truncate font-medium">{branch.name}</span>
          </span>
        }
        share={usageShareLabel(branch.total, total)}
        total={branch.total}
        usd={branch.usd}
        priced={branch.priced}
        strong
      />
      {branch.children.map((row) => {
        const dim = focusModel != null && focusModel !== row.model;
        const server = row.server > 0 ? `${formatTokenCount(row.server)} on a server` : "";
        return (
          <div
            key={row.model || "unknown"}
            tabIndex={0}
            onMouseEnter={() => onEnter(row.model)}
            onMouseLeave={onLeave}
            onFocus={() => onEnter(row.model)}
            onBlur={onLeave}
            className={`pl-6 outline-none transition-opacity ${dim ? "opacity-35" : ""}`}
          >
            <UsageLine
              name={
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 truncate text-ink/80" title={row.name}>
                    {row.name}
                  </span>
                  {server ? <span className="shrink-0 text-[11px] text-muted">{server}</span> : null}
                </span>
              }
              share={usageShareLabel(row.total, total)}
              total={row.total}
              usd={row.usd}
              priced={row.priced}
            />
          </div>
        );
      })}
    </div>
  );
}

/** One line: name, share, tokens, cost. The numbers stay in columns so providers can be compared. */
function UsageLine({
  name,
  share,
  total,
  usd,
  priced,
  strong = false,
}: {
  name: ReactNode;
  share: string;
  total: number;
  usd: number;
  priced: boolean;
  strong?: boolean;
}) {
  return (
    <div
      className={`grid grid-cols-[minmax(0,1fr)_3.25rem_4.25rem_4.75rem] items-baseline gap-x-3 py-0.5 ${
        strong ? "text-[13px]" : "text-[12px]"
      }`}
    >
      <div className="min-w-0">{name}</div>
      <div className="text-right text-[11px] tabular-nums text-muted">{share}</div>
      <div className="text-right tabular-nums">{formatTokenCount(total)}</div>
      <div
        className={`text-right text-[11px] tabular-nums ${priced ? "text-muted" : "text-muted/50"}`}
        title={priced ? undefined : "No list price"}
      >
        {priced ? formatUsd(usd) : "—"}
      </div>
    </div>
  );
}

/** The provider's own mark, in that provider's color. Unknown models stay muted. */
function ProviderMark({ model }: { model: string }) {
  const id = model.trim();
  if (!id) return <span className="usage-dot bg-muted/50" />;
  const profile = providerProfile(id);
  if (profile.id === "minimax") {
    return (
      <span className="group/minimax flex size-4 shrink-0 items-center justify-center" data-colored>
        <Symbol name={profile.symbol} className="size-3.5" />
      </span>
    );
  }
  const color =
    profile.id === "anthropic" ? "text-[#d97757]" : profile.id === "openai" ? "text-[#10a37f]" : "usage-mark-xai";
  return (
    <span className={`flex size-4 shrink-0 items-center justify-center ${color}`}>
      <Symbol name={profile.symbol} className="size-3.5" />
    </span>
  );
}

const PROVIDER_NAMES: Record<ProviderId, string> = {
  xai: "Grok",
  anthropic: "Claude",
  minimax: "MiniMax",
  openai: "OpenAI",
};

function shareOf(models: UsageModel[], cost: ReturnType<typeof estimateUsageCost>): BreakdownRow[] {
  return models
    .map((row) => ({
      model: row.model,
      name: formatModelName(row.model),
      mark: row.model,
      total: row.total,
      client: row.client,
      server: row.server,
      usd: cost.byModel[row.model.trim()] ?? 0,
      priced: modelRate(row.model) != null,
    }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

/** One row per provider, largest first. Cost is the sum of its priced models. */
function providerRows(models: BreakdownRow[]): BreakdownRow[] {
  const groups = new Map<string, BreakdownRow>();
  for (const row of models) {
    const provider = providerFor(row.model);
    const id = provider === "xai" && !row.model.trim().toLowerCase().startsWith("grok") ? "other" : provider;
    const prev = groups.get(id);
    if (prev) {
      prev.total += row.total;
      prev.client += row.client;
      prev.server += row.server;
      prev.usd += row.usd;
      prev.priced = prev.priced || row.priced;
      continue;
    }
    groups.set(id, {
      model: id,
      name: id === "other" ? "Other" : PROVIDER_NAMES[id],
      mark: row.mark,
      total: row.total,
      client: row.client,
      server: row.server,
      usd: row.usd,
      priced: row.priced,
    });
  }
  return [...groups.values()].sort((a, b) => b.usd - a.usd || b.total - a.total || a.name.localeCompare(b.name));
}

function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { id: T; label: string }[];
  onChange: (id: T) => void;
}) {
  return (
    <div className="flex gap-px rounded-[7px] bg-wash p-0.5" role="group" aria-label={label}>
      {options.map((opt) => (
        <button
          key={String(opt.id)}
          type="button"
          aria-pressed={value === opt.id}
          onClick={() => onChange(opt.id)}
          className={`rounded-[5px] px-2.5 py-1 text-[11px] leading-none ${
            value === opt.id ? "bg-ink text-canvas" : "text-muted hover:text-ink"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
