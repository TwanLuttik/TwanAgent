import type { MachineCard as MachineCardData } from "../../lib/tauri-api/machines";
import { GreenBar, GreenMeter, GreenSpark } from "../GreenMeter";
import { formatCardDuration, formatMachineSpec, formatUsage, machineCardStatus } from "../../lib/machine-card";

/** The cloud machine hover card: size, boot, and live CPU, memory, and disk. */
export function MachineCard({
  card,
  pending,
  history,
  knownName = "",
  knownOnline = null,
}: {
  card: MachineCardData | null;
  pending: boolean;
  history: { cpu: number[]; memory: number[] };
  /** Name and reach already known from the chat, before the live sample returns. */
  knownName?: string;
  knownOnline?: boolean | null;
}) {
  const name = card?.name?.trim() || knownName.trim() || "Machine";
  const measured = card != null && (card.cpu_percent != null || card.cpus > 0 || card.memory_total > 0);
  const status = machineCardStatus({
    card: card ? { awake: card.awake === true, measured } : null,
    knownOnline,
    pending,
  });
  const awake = status.awake;
  const spec = card ? formatMachineSpec(card.cpus, card.memory_total, card.disk_total) : "";
  const cpu = card?.cpu_percent;
  const memory = card ? formatUsage(card.memory_used, card.memory_total) : "";
  const disk = card ? formatUsage(card.disk_used, card.disk_total) : "";
  const diskPct =
    card && card.disk_total > 0 && card.disk_used != null
      ? Math.max(0, Math.min(100, (card.disk_used / card.disk_total) * 100))
      : 0;
  const rows = card ? timingRows(card) : [];
  return (
    <span className="block w-[220px] px-2.5 pt-2 pb-2 text-ink">
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-medium leading-4">{name}</span>
          {spec ? <span className="mt-0.5 block truncate text-[11px] text-muted">{spec}</span> : null}
        </span>
        <span className={`flex shrink-0 items-center gap-1 text-[11px] ${awake ? "text-ok" : "text-muted"}`}>
          <span className={`size-1.5 rounded-full ${awake ? "bg-ok" : "bg-muted/70"}`} />
          {status.label}
        </span>
      </span>
      {rows.length ? (
        <span className="mt-2 grid gap-0.5">
          {rows.map((row) => (
            <span key={row.label} className="flex items-baseline justify-between gap-2 text-[12px]">
              <span className="text-muted">{row.label}</span>
              <span className="tabular-nums text-ink/80">{row.value}</span>
            </span>
          ))}
        </span>
      ) : null}
      {cpu != null ? (
        <GreenMeter label="CPU" value={`${Math.round(cpu)}%`}>
          <GreenSpark values={history.cpu.length ? history.cpu : [cpu / 100]} />
        </GreenMeter>
      ) : null}
      {card && (card.memory_used != null || card.memory_total > 0) && awake ? (
        <GreenMeter label="Memory" value={memory}>
          <GreenSpark
            dotted
            values={
              history.memory.length
                ? history.memory
                : [card.memory_total > 0 && card.memory_used != null ? card.memory_used / card.memory_total : 0]
            }
          />
        </GreenMeter>
      ) : null}
      {disk ? (
        <GreenMeter label="Disk" value={disk}>
          <GreenBar share={diskPct / 100} />
        </GreenMeter>
      ) : null}
    </span>
  );
}

function timingRows(card: MachineCardData): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const initialize = card.initialize_ms != null ? formatCardDuration(card.initialize_ms) : "";
  const refresh = card.refresh_ms != null ? formatCardDuration(card.refresh_ms) : "";
  const startup = card.startup_ms != null ? formatCardDuration(card.startup_ms) : "";
  if (initialize) rows.push({ label: "Initialize", value: initialize });
  if (refresh) rows.push({ label: "Refresh", value: refresh });
  if (startup) {
    const entries = card.startup_entries && card.startup_entries > 0 ? ` · ${card.startup_entries} entries` : "";
    rows.push({ label: `Startup${entries}`, value: startup });
  }
  return rows;
}
