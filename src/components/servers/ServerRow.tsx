import { cn } from "../../lib/cn";
import { seriesNote, sparkSeries, usedShare } from "../../lib/host-stats";
import { formatUsage } from "../../lib/machine-card";
import { loginLabel, machineKind } from "../../lib/server-add";
import { serverReachView } from "../../lib/server-reach";
import type { AgentServer, HostSample, ServerHost, ServerInstallStatus } from "../../lib/tauri";
import { GreenBar, GreenMeter, GreenSpark } from "../GreenMeter";
import { Symbol } from "../Symbol";
import { Button } from "../ui";
import { newerVersion, pressable, reachLabel, surface, Tag, Tile, versionLabel } from "./ServerChrome";

export type InstallView = ServerInstallStatus | "checking" | "copying";

export function reachOf(
  status: InstallView | undefined,
  watched: boolean | null = null,
): { label: string; online: boolean | null } {
  return serverReachView(status, watched);
}

/** Machine icon with its reachability on the corner. */
export function ServerTile({ host, online, size }: { host: string; online: boolean | null; size?: "md" | "lg" }) {
  return (
    <Tile icon={machineKind(host).icon} size={size}>
      <span
        title={reachLabel(online)}
        className={cn(
          "absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-canvas",
          size === "lg" ? "size-3" : "size-2.5",
          online == null ? "animate-pulse bg-muted" : online ? "bg-ok" : "bg-err",
        )}
      />
    </Tile>
  );
}

export function ServerRow({
  row,
  status,
  reach = null,
  projects,
  host,
  hostPending = false,
  onOpen,
  onMove,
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
  onMove: () => void;
}) {
  const { online } = reachOf(status, reach);
  const known = status && typeof status !== "string" ? status : null;
  const live = Boolean(online && known?.online);
  const updateReady = live && known?.installed ? newerVersion(known) : "";
  const canMeter = Boolean(online && known?.installed && row.paired);
  const sample = host?.latest ?? null;
  const facts = [
    known?.installed ? versionLabel(known) : "",
    projects === 1 ? "1 project" : `${projects} projects`,
  ].filter(Boolean);
  return (
    <div className={cn(surface, "group relative transition-colors hover:bg-ink/[0.055] has-[>button:focus-visible]:ring-2 has-[>button:focus-visible]:ring-accent/40")}>
      <button type="button" aria-label={`Open ${row.name}`} onClick={onOpen} className={cn(pressable, "absolute inset-0 rounded-[12px] focus-visible:ring-0!")} />
      <div className="pointer-events-none relative flex items-center gap-3.5 px-4 py-3.5">
        <ServerTile host={row.host} online={online} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[14px] font-medium text-ink">{row.name}</span>
            {status === "copying" ? <Tag tone="accent">Installing</Tag> : null}
            {online === false ? <Tag tone="err">Offline</Tag> : null}
            {online == null ? <Tag>Checking</Tag> : null}
            {live && !known?.installed ? <Tag tone="warn">Not installed</Tag> : null}
            {live && known?.installed && !row.paired ? <Tag tone="warn">Not paired</Tag> : null}
            {updateReady ? (
              <Tag tone="accent" title={`${updateReady} is ready`}>
                Update available
              </Tag>
            ) : null}
          </div>
          <div className="mt-0.5 truncate font-mono text-[12px] text-muted">{loginLabel(row)}</div>
        </div>
        {online === false ? (
          <Button size="sm" className="pointer-events-auto shrink-0" onClick={onMove}>
            Change address
          </Button>
        ) : (
          <span className="hidden shrink-0 text-right text-[12px] leading-[1.5] text-muted tabular-nums @md:block">
            {facts.map((fact) => (
              <span key={fact} className="block">
                {fact}
              </span>
            ))}
          </span>
        )}
        <Symbol name="chevron.right" className="size-3.5 text-muted transition-transform group-hover:translate-x-0.5" />
      </div>
      {canMeter && sample ? (
        <div className="pointer-events-none relative border-t border-ink/[0.06] px-4 pt-1 pb-3">
          <HostMeters sample={sample} history={host ? sparkSeries(host) : []} />
        </div>
      ) : canMeter && hostPending ? (
        <HostMetersSkeleton />
      ) : canMeter && host === null ? (
        <div className="pointer-events-none relative border-t border-ink/[0.06] px-4 py-2.5 text-[12px] text-muted">
          CPU, memory, and disk show up after this server is updated.
        </div>
      ) : null}
    </div>
  );
}

export function HostMeters({ sample, history }: { sample: HostSample; history: HostSample[] }) {
  const series = history.length > 0 ? history : [sample];
  const cpu = series.map((row) => row.cpu_pct / 100);
  const memorySeries = series.map((row) => usedShare(row.mem_used, row.mem_total));
  const disk = usedShare(sample.disk_used, sample.disk_total);
  return (
    <span className="grid grid-cols-1 gap-x-6 @md:grid-cols-3">
      <GreenMeter label="CPU" value={`${Math.round(sample.cpu_pct)}%`} note={seriesNote(series)}>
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

export function HostMetersSkeleton() {
  return (
    <div className="pointer-events-none relative grid grid-cols-3 gap-6 border-t border-ink/[0.06] px-4 py-3.5" aria-hidden>
      {[0, 1, 2].map((item) => (
        <span key={item} className="grid gap-3">
          <span className="flex justify-between">
            <span className="h-2.5 w-10 animate-pulse rounded-full bg-ink/[0.07]" />
            <span className="h-2.5 w-12 animate-pulse rounded-full bg-ink/[0.07]" />
          </span>
          <span className="h-1.5 animate-pulse rounded-full bg-ink/[0.05]" />
        </span>
      ))}
    </div>
  );
}

export function NoServers({ onAdd }: { onAdd: () => void }) {
  const points = [
    { icon: "magnifyingglass", title: "Find a machine", text: "Pick one nearby or type its address." },
    { icon: "arrow.down.to.line", title: "Install or connect", text: "An existing TwanAgent server is detected for you." },
    { icon: "bolt", title: "Work remotely", text: "Files, chats, and tools all live on that machine." },
  ];
  return (
    <div className={cn(surface, "grid justify-items-center px-6 py-10 text-center")}>
      <span className="flex size-14 items-center justify-center rounded-[16px] bg-accent/12 text-accent">
        <Symbol name="cloud.server" className="size-7" />
      </span>
      <h3 className="mt-4 mb-0 text-[16px] font-semibold tracking-[-0.01em] text-ink">Add your first server</h3>
      <p className="mt-1.5 mb-0 max-w-sm text-[13px] leading-relaxed text-muted">
        Any machine you can reach over SSH can host TwanAgent projects.
      </p>
      <Button variant="primary" className="mt-5" onClick={onAdd}>
        <Symbol name="plus" className="size-3.5" />
        Add server
      </Button>
      <ol className="m-0 mt-9 grid w-full list-none gap-4 p-0 text-left @lg:grid-cols-3">
        {points.map((point) => (
          <li key={point.title} className="flex items-start gap-2.5">
            <Tile icon={point.icon} />
            <span>
              <span className="block text-[13px] text-ink">{point.title}</span>
              <span className="mt-0.5 block text-[12px] leading-snug text-muted">{point.text}</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
