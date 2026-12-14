import { Symbol } from "../Symbol";
import { GreenBar, GreenMeter, GreenSpark } from "../GreenMeter";
import { seriesNote, sparkSeries, usedShare } from "../../lib/host-stats";
import { formatUsage } from "../../lib/machine-card";
import { serverReachView } from "../../lib/server-reach";
import type { AgentServer, HostSample, ServerHost, ServerInstallStatus } from "../../lib/tauri";
import { newerVersion, versionLabel } from "./ConnectSteps";

export type InstallView = ServerInstallStatus | "checking" | "copying";

export function reachOf(
  status: InstallView | undefined,
  watched: boolean | null = null,
): { label: string; online: boolean | null } {
  return serverReachView(status, watched);
}

export function ServerRow({
  row,
  status,
  reach = null,
  projects,
  host,
  hostPending = false,
  onOpen,
}: {
  row: AgentServer;
  status: InstallView | undefined;
  /** Last port check. Shown before the install read finishes. */
  reach?: boolean | null;
  projects: number;
  /** Null when this server has no stored samples. Omitted until the first read. */
  host?: ServerHost | null;
  hostPending?: boolean;
  onOpen: () => void;
}) {
  const { label, online } = reachOf(status, reach);
  const known = status && typeof status !== "string" ? status : null;
  const address = `${row.user}@${row.host}${row.port === 22 ? "" : `:${row.port}`}`;
  const updateReady = Boolean(known?.online && known.installed && newerVersion(known));
  const program = !known
    ? ""
    : !known.online
      ? "SSH did not answer"
      : known.installed
        ? versionLabel(known)
        : "Not installed";
  const canMeter = Boolean(online && known?.installed && row.paired);
  const sample = host?.latest ?? null;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full flex-col gap-3 rounded-2xl border border-line/80 bg-panel px-3.5 py-3 text-left transition-colors hover:border-ink/25"
    >
      <span className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-inset text-accent">
          <Symbol name="server.rack" className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-[13px] font-medium text-ink">{row.name}</span>
            <StatusPill online={online} label={online == null ? "Checking" : label} />
          </span>
          <span className="mt-0.5 block truncate text-[12px] text-muted">{address}</span>
          {program ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-muted">
              <span className="truncate">{program}</span>
              {updateReady && known ? (
                <span className="inline-flex shrink-0 items-center rounded-full bg-ok/15 px-1.5 py-0.5 text-[11px] font-medium text-ok">
                  {newerVersion(known)}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-2 pt-0.5 text-[12px] text-muted">
          <span className="tabular-nums">{projects === 1 ? "1 project" : `${projects} projects`}</span>
          <Symbol name="chevron.right" className="size-3.5 transition-transform group-hover:translate-x-0.5" />
        </span>
      </span>
      {canMeter && sample ? (
        <span className="border-t border-line/50 pt-2.5">
          <HostMeters sample={sample} history={host ? sparkSeries(host) : []} />
        </span>
      ) : canMeter && hostPending ? (
        <HostMetersSkeleton />
      ) : canMeter && host === null ? (
        <span className="border-t border-line/50 pt-2 text-[11px] text-muted">
          CPU, memory, and disk show up after this server is updated.
        </span>
      ) : null}
    </button>
  );
}

function StatusPill({ online, label }: { online: boolean | null; label: string }) {
  const tone = online == null ? "text-muted" : online ? "text-ok" : "text-err";
  const dot = online == null ? "animate-pulse bg-muted" : online ? "bg-ok" : "bg-err";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-[11px] font-medium ${tone}`}>
      <span className={`size-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  );
}

export function HostMeters({ sample, history }: { sample: HostSample; history: HostSample[] }) {
  const series = history.length > 0 ? history : [sample];
  const cpu = series.map((row) => row.cpu_pct / 100);
  const memorySeries = series.map((row) => usedShare(row.mem_used, row.mem_total));
  const disk = usedShare(sample.disk_used, sample.disk_total);
  return (
    <span className="grid grid-cols-3 gap-4">
      <GreenMeter label="CPU" value={`${sample.cpu_pct}%`} note={seriesNote(series)}>
        <GreenSpark values={cpu} />
      </GreenMeter>
      <GreenMeter label="Memory" value={formatUsage(sample.mem_used, sample.mem_total)}>
        <GreenSpark dotted values={memorySeries.length ? memorySeries : [usedShare(sample.mem_used, sample.mem_total)]} />
      </GreenMeter>
      <GreenMeter label="Disk" value={formatUsage(sample.disk_used, sample.disk_total)}>
        <GreenBar share={disk} warn={disk >= 0.9} />
      </GreenMeter>
    </span>
  );
}

function HostMetersSkeleton() {
  return (
    <span className="grid grid-cols-3 gap-3 border-t border-line/50 pt-2.5" aria-hidden>
      {[0, 1, 2].map((item) => (
        <span key={item} className="grid gap-1.5">
          <span className="h-2 w-10 rounded-full bg-wash-strong" />
          <span className="h-3 w-16 animate-pulse rounded-full bg-wash-strong" />
          <span className="h-1 animate-pulse rounded-full bg-wash-strong" />
        </span>
      ))}
    </span>
  );
}
