import { useEffect, useId, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import {
  formatUptime,
  growthLabel,
  HOST_RANGES,
  hostRangeSeries,
  hostTone,
  nearestPoint,
  percentLabel,
  seriesSummary,
  sparkSeries,
  timeChartPath,
  usedShare,
  type HostRange,
  type HostTone,
} from "../../lib/host-stats";
import { formatUsage } from "../../lib/machine-card";
import type { HostSample, ServerHost, ServerStorage } from "../../lib/tauri";
import { formatBytes } from "../../lib/usage";
import { Segmented } from "../ui";
import { Card, Section, surface, toneText } from "./ServerChrome";

const W = 300;
const H = 60;
/** Pushes come every two seconds. This long without one means the feed stopped. */
const STALE_MS = 10_000;

const fill: Record<HostTone, string> = { ok: "bg-ok", warn: "bg-warn", err: "bg-err" };

const cpuOf = (row: HostSample) => usedShare(row.cpu_pct, 100);
const memOf = (row: HostSample) => usedShare(row.mem_used, row.mem_total);

function Trace({ rows, read, tone, className }: { rows: HostSample[]; read: (row: HostSample) => number; tone: HostTone; className: string }) {
  const id = useId().replace(/[^\w-]/g, "");
  const { line, area } = timeChartPath(rows.map((row) => ({ at: row.at, value: read(row) })), W, H);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={cn("block w-full overflow-visible", toneText(tone), className)} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Bar({ share, label, mark }: { share: number; label: string; mark?: number }) {
  const tone = hostTone(share);
  return (
    <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} className="relative flex h-1.5 w-full overflow-hidden rounded-full bg-ink/10">
      <span className={cn("flex h-full rounded-full transition-[width] duration-500 motion-reduce:transition-none", fill[tone])} style={{ width: `${share > 0 ? Math.max(2, share * 100) : 0}%` }}>
        {mark ? <span className="h-full shrink-0 bg-accent" style={{ width: `${Math.min(100, Math.max(4, mark * 100))}%` }} /> : null}
      </span>
    </span>
  );
}

/** One compact line of readings for the server list. */
export function HostMeters({ host, sample }: { host: ServerHost; sample: HostSample }) {
  const series = sparkSeries(host);
  const rows = series.length ? series : [sample];
  const cpu = cpuOf(sample);
  const mem = memOf(sample);
  const disk = usedShare(sample.disk_used, sample.disk_total);
  const cell = (label: string, share: number, detail: string, body: ReactNode) => (
    <span className="grid min-w-0 gap-1.5">
      <span className="flex items-baseline gap-2 text-[12px]">
        <span className="text-muted">{label}</span>
        <span className="min-w-0 flex-1 truncate text-right text-[11px] text-muted tabular-nums">{detail}</span>
        <span className={cn("font-medium tabular-nums", hostTone(share) === "ok" ? "text-ink" : toneText(hostTone(share)))}>{percentLabel(share)}</span>
      </span>
      {body}
    </span>
  );
  return (
    <span className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-3">
      {cell("CPU", cpu, host.details?.cores ? `${host.details.cores} cores` : "", <Trace rows={rows} read={cpuOf} tone={hostTone(cpu)} className="h-5 border-b border-ink/[0.06]" />)}
      {cell("Memory", mem, formatUsage(sample.mem_used, sample.mem_total), <Trace rows={rows} read={memOf} tone={hostTone(mem)} className="h-5 border-b border-ink/[0.06]" />)}
      {cell(
        "Disk",
        disk,
        formatUsage(sample.disk_used, sample.disk_total),
        <span className="flex h-5 items-end pb-px">
          <Bar share={disk} label="Disk used" />
        </span>,
      )}
    </span>
  );
}

function clock(at: number, range: HostRange): string {
  return new Date(at).toLocaleTimeString([], range === "live" ? { hour: "numeric", minute: "2-digit", second: "2-digit" } : { hour: "numeric", minute: "2-digit" });
}

function ago(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s ago`;
  return `${formatUptime(ms)} ago`;
}

function Head({ label, value, detail, tone }: { label: string; value: string; detail: string; tone: HostTone }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="shrink-0 tabular-nums text-muted">{label}</span>
        <span className="truncate text-muted tabular-nums">{detail}</span>
      </div>
      <div className={cn("mt-1 text-[22px] leading-7 font-semibold tracking-[-0.02em] tabular-nums", tone === "ok" ? "text-ink" : toneText(tone))}>{value}</div>
    </div>
  );
}

function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="m-0 mt-auto flex flex-wrap gap-x-4 gap-y-1 text-[11px] tabular-nums">
      {items.map(([label, value]) => (
        <div key={label} className="flex gap-1.5">
          <dt className="text-muted">{label}</dt>
          <dd className="m-0 text-ink/85">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TrendCell({
  label,
  rows,
  sample,
  range,
  read,
  detail,
  hover,
  onHover,
}: {
  label: string;
  rows: HostSample[];
  sample: HostSample;
  range: HostRange;
  read: (row: HostSample) => number;
  detail: (row: HostSample) => string;
  hover: number | null;
  onHover: (index: number | null) => void;
}) {
  const values = rows.map(read);
  const { avg, peak } = seriesSummary(values);
  const at = hover != null && hover < rows.length ? hover : null;
  const shown = at != null ? rows[at] : sample;
  const tone = hostTone(read(sample));
  const first = rows[0]?.at ?? 0;
  const span = (rows[rows.length - 1]?.at ?? 0) - first;
  const x = at != null && span > 0 ? ((rows[at].at - first) / span) * 100 : 0;
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4 py-3.5">
      <Head label={label} value={percentLabel(read(shown))} detail={detail(shown)} tone={hostTone(read(shown))} />
      <div
        className="relative h-16"
        role="img"
        aria-label={`${label} over time. Average ${percentLabel(avg)}, peak ${percentLabel(peak)}.`}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          if (rows.length > 1 && box.width > 0) onHover(nearestPoint(rows, (event.clientX - box.left) / box.width));
        }}
        onPointerLeave={() => onHover(null)}
      >
        <span className="absolute inset-x-0 top-0 border-t border-dashed border-ink/[0.07]" />
        <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-ink/[0.07]" />
        <span className="absolute inset-x-0 bottom-0 border-t border-ink/10" />
        <Trace rows={rows} read={read} tone={tone} className="absolute inset-0 h-full" />
        {at != null ? (
          <>
            <span className="pointer-events-none absolute inset-y-0 w-px bg-ink/25" style={{ left: `${x}%` }} />
            <span
              className={cn("pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-canvas", fill[tone])}
              style={{ left: `${x}%`, top: `${((1 + (1 - values[at]) * (H - 2)) / H) * 100}%` }}
            />
          </>
        ) : null}
      </div>
      <div className="-mt-1.5 flex justify-between text-[10px] text-muted/80 tabular-nums">
        {at != null ? (
          <span className="w-full text-center text-ink/85">{clock(shown.at, range)}</span>
        ) : (
          <>
            <span>{span > 0 ? ago(span) : "Collecting…"}</span>
            <span>Now</span>
          </>
        )}
      </div>
      <Facts items={[["Avg", percentLabel(avg)], ["Peak", percentLabel(peak)]]} />
    </div>
  );
}

function DiskCell({ rows, sample, storage }: { rows: HostSample[]; sample: HostSample; storage: ServerStorage | null }) {
  const known = sample.disk_total > 0;
  const share = usedShare(sample.disk_used, sample.disk_total);
  const own = storage && storage.bytes > 0 ? Math.min(storage.bytes, sample.disk_used) : 0;
  const growth = rows.length > 1 ? growthLabel(rows[0].disk_used, sample.disk_used) : "";
  const tone = hostTone(share);
  const legend: [string, string, string][] = [
    ...(own ? ([["TwanAgent", formatBytes(own), "bg-accent"]] as [string, string, string][]) : []),
    [own ? "Other" : "Used", formatBytes(sample.disk_used - own), fill[tone]],
    ["Free", formatBytes(Math.max(0, sample.disk_total - sample.disk_used)), "bg-ink/15"],
  ];
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4 py-3.5">
      <Head label="Disk" value={known ? percentLabel(share) : "—"} detail={formatUsage(sample.disk_used, sample.disk_total)} tone={tone} />
      {known ? (
        <>
          <div className="grid gap-2.5 pt-1">
            <Bar share={share} label="Disk used" mark={own ? own / sample.disk_used : 0} />
            <ul className="m-0 grid list-none gap-1 p-0 text-[11px] tabular-nums">
              {legend.map(([label, value, swatch]) => (
                <li key={label} className="flex items-center gap-1.5">
                  <span className={cn("size-1.5 rounded-full", swatch)} />
                  <span className="flex-1 text-muted">{label}</span>
                  <span className="text-ink/85">{value}</span>
                </li>
              ))}
            </ul>
          </div>
          <Facts items={[["Change", growth || "Steady"]]} />
        </>
      ) : (
        <p className="m-0 text-[12px] text-muted">This server did not report its disk.</p>
      )}
    </div>
  );
}

/** True while pushes keep arriving. */
function useFeedAlive(at: number | undefined): boolean {
  const [alive, setAlive] = useState(false);
  useEffect(() => {
    if (at == null) return;
    setAlive(true);
    const timer = window.setTimeout(() => setAlive(false), STALE_MS);
    return () => window.clearTimeout(timer);
  }, [at]);
  return alive;
}

/** Resources of one server: trends for CPU and memory, disk space, and what the machine is. */
export function HostStats({ host, sample, storage }: { host: ServerHost; sample: HostSample; storage: ServerStorage | null }) {
  const [picked, setPicked] = useState<HostRange | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const live = host.live ?? [];
  const alive = useFeedAlive(live[live.length - 1]?.at);
  const range = picked ?? (live.length > 1 ? "live" : "day");
  const series = hostRangeSeries(host, range);
  const rows = series.length ? series : [sample];
  const details = host.details ?? null;
  const cores = details?.cores ? `${details.cores} ${details.cores === 1 ? "core" : "cores"}` : "";
  const shared = { rows, sample, range, hover, onHover: setHover };

  const facts: { label: string; value: string; title?: string }[] = [];
  if (details) {
    if (details.os) facts.push({ label: "System", value: details.os.replace(/^Linux \((.+)\)$/, "$1"), title: details.kernel ? `Kernel ${details.kernel}` : undefined });
    const chip = [details.cpu_brand, details.arch].filter(Boolean).join(" · ");
    if (chip) facts.push({ label: "Processor", value: chip, title: chip });
    const uptime = details.booted_at > 0 ? formatUptime(sample.at - details.booted_at) : "";
    if (uptime) facts.push({ label: "Uptime", value: uptime, title: `Started ${new Date(details.booted_at).toLocaleString()}` });
    if (details.load.length === 3) {
      facts.push({ label: "Load", value: details.load.map((value) => value.toFixed(2)).join(" · "), title: "Average load over 1, 5, and 15 minutes" });
    }
    if (details.swap_total > 0) facts.push({ label: "Swap", value: formatUsage(details.swap_used, details.swap_total) });
  }

  return (
    <Section
      title="Resources"
      aside={
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5 text-[11px] text-muted" title={alive ? "Updating every 2 seconds" : "Waiting for live readings"}>
            <span className={cn("size-1.5 rounded-full", alive ? "animate-pulse bg-ok motion-reduce:animate-none" : "bg-muted/60")} />
            {alive ? "Updating live" : `As of ${clock(sample.at, "hour")}`}
          </span>
          <Segmented
            label="Resource range"
            look="flat"
            value={range}
            options={HOST_RANGES}
            onChange={(id) => {
              setPicked(id);
              setHover(null);
            }}
          />
        </div>
      }
    >
      <Card>
        <div className="grid grid-cols-1 divide-y divide-ink/[0.06] @xl:grid-cols-3 @xl:divide-x @xl:divide-y-0">
          <TrendCell label="CPU" read={cpuOf} detail={() => cores} {...shared} />
          <TrendCell label="Memory" read={memOf} detail={(row) => formatUsage(row.mem_used, row.mem_total)} {...shared} />
          <DiskCell rows={rows} sample={sample} storage={storage} />
        </div>
        {facts.length ? (
          <dl className="m-0 flex flex-wrap justify-between gap-x-6 gap-y-3 px-4 py-3">
            {facts.map((fact) => (
              <div key={fact.label} className="min-w-0" title={fact.title ?? fact.value}>
                <dt className="text-[11px] text-muted">{fact.label}</dt>
                <dd className="m-0 mt-0.5 truncate text-[12px] text-ink/90 tabular-nums">{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </Card>
    </Section>
  );
}

export function HostStatsSkeleton() {
  return (
    <Section title="Resources">
      <div className={cn(surface, "grid grid-cols-1 gap-6 p-4 @xl:grid-cols-3")} aria-hidden>
        {[0, 1, 2].map((item) => (
          <div key={item} className="grid gap-3">
            <span className="h-2.5 w-14 animate-pulse rounded-full bg-ink/[0.07]" />
            <span className="h-6 w-16 animate-pulse rounded-[6px] bg-ink/[0.07]" />
            <span className="h-16 animate-pulse rounded-[6px] bg-ink/[0.04]" />
          </div>
        ))}
      </div>
    </Section>
  );
}
