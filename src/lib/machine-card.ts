/** Bytes as gigabytes, matching the machine card: `16` or `5.3`. */
export function formatGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  const gb = bytes / (1024 * 1024 * 1024);
  const whole = Math.round(gb);
  if (gb >= 10 && Math.abs(gb - whole) < 0.05) return String(whole);
  return gb.toFixed(1);
}

/** `5.3 of 16 GB`. Zero used is still a reading. A missing used size shows only the total. */
export function formatUsage(used: number | null | undefined, total: number): string {
  const totalLabel = formatGb(total);
  if (used != null && Number.isFinite(used) && used >= 0 && totalLabel) {
    const usedLabel = used > 0 ? formatGb(used) : "0";
    return usedLabel ? `${usedLabel} of ${totalLabel} GB` : `${totalLabel} GB`;
  }
  const usedLabel = used != null && used > 0 ? formatGb(used) : "";
  if (totalLabel) return `${totalLabel} GB`;
  if (usedLabel) return `${usedLabel} GB`;
  return "";
}

/** `11s`, `1m 42s`. */
export function formatCardDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  if (min < 60) return rest ? `${min}m ${rest}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const minRest = min % 60;
  return minRest ? `${hr}h ${minRest}m` : `${hr}h`;
}

/** `4 vCPU · 16 GB · 64 GB disk`. Empty pieces drop out. */
export function formatMachineSpec(cpus: number, memory: number, disk: number): string {
  const parts: string[] = [];
  if (cpus > 0) parts.push(`${cpus} vCPU`);
  const memoryLabel = formatGb(memory);
  if (memoryLabel) parts.push(`${memoryLabel} GB`);
  const diskLabel = formatGb(disk);
  if (diskLabel) parts.push(`${diskLabel} GB disk`);
  return parts.join(" · ");
}

/**
 * Header state for the machine card. A chat already running on the server is
 * enough to call it awake. A sample with real numbers can still say it stopped.
 */
export function machineCardStatus(input: {
  card: { awake: boolean; measured: boolean } | null;
  knownOnline: boolean | null;
  pending: boolean;
}): { label: string; awake: boolean } {
  if (input.card?.measured) {
    return input.card.awake
      ? { label: "Awake", awake: true }
      : { label: "Stopped", awake: false };
  }
  if (input.knownOnline === true || input.card?.awake) return { label: "Awake", awake: true };
  if (input.knownOnline === false) return { label: "Stopped", awake: false };
  if (input.pending) return { label: "Checking", awake: false };
  return { label: "Unknown", awake: false };
}

export type MachineReading = {
  name: string;
  awake: boolean;
  cpus: number;
  memory_total: number;
  memory_used: number | null;
  disk_total: number;
  disk_used: number | null;
  cpu_percent: number | null;
  initialize_ms: number | null;
  refresh_ms: number | null;
  startup_ms: number | null;
  startup_entries: number | null;
  computer_name: string;
};

export type HostReading = {
  cpu_pct: number;
  mem_used: number;
  mem_total: number;
  disk_used: number;
  disk_total: number;
};

/** The live socket sample replaces CPU, memory, and disk. Boot timings stay from the first read. */
export function withHostSample(card: MachineReading | null, sample: HostReading, name = ""): MachineReading {
  return {
    name: card?.name?.trim() || name,
    awake: true,
    cpus: card?.cpus ?? 0,
    memory_total: sample.mem_total || card?.memory_total || 0,
    memory_used: sample.mem_used,
    disk_total: sample.disk_total || card?.disk_total || 0,
    disk_used: sample.disk_used,
    cpu_percent: sample.cpu_pct,
    initialize_ms: card?.initialize_ms ?? null,
    refresh_ms: card?.refresh_ms ?? null,
    startup_ms: card?.startup_ms ?? null,
    startup_entries: card?.startup_entries ?? null,
    computer_name: card?.computer_name ?? "",
  };
}

/** A slower SSH card must not paint over numbers that already arrived on the socket. */
export function keepLiveNumbers(live: MachineReading | null, fresh: MachineReading): MachineReading {
  if (!live || live.cpu_percent == null) return fresh;
  return {
    ...fresh,
    awake: live.awake || fresh.awake,
    cpu_percent: live.cpu_percent,
    memory_used: live.memory_used,
    memory_total: live.memory_total || fresh.memory_total,
    disk_used: live.disk_used,
    disk_total: live.disk_total || fresh.disk_total,
  };
}

/** The last samples, as 0–1 traces. */
export function historyFromSamples(rows: HostReading[], cap = 36): { cpu: number[]; memory: number[] } {
  const tail = rows.slice(-cap);
  return {
    cpu: tail.map((row) => row.cpu_pct / 100),
    memory: tail.filter((row) => row.mem_total > 0).map((row) => row.mem_used / row.mem_total),
  };
}

export function pushHostHistory(
  prev: { cpu: number[]; memory: number[] },
  sample: HostReading,
  cap = 36,
): { cpu: number[]; memory: number[] } {
  const cpu = [...prev.cpu, sample.cpu_pct / 100].slice(-cap);
  const memory = sample.mem_total > 0 ? [...prev.memory, sample.mem_used / sample.mem_total].slice(-cap) : prev.memory;
  return { cpu, memory };
}

/** A smooth line through 0–1 samples. One sample becomes a flat line. */
export function sparklinePath(values: readonly number[], width: number, height: number): { line: string; area: string } {
  const pad = 2;
  const points = values.length >= 2 ? values : values.length === 1 ? [values[0], values[0]] : [0, 0];
  const step = points.length === 1 ? 0 : (width - pad * 2) / (points.length - 1);
  const coords = points.map((value, index) => {
    const clamped = Math.max(0, Math.min(1, value));
    const x = pad + index * step;
    const y = pad + (1 - clamped) * (height - pad * 2);
    return [x, y] as const;
  });
  const line = coords.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const last = coords[coords.length - 1];
  const first = coords[0];
  const area = `${line} L${last[0].toFixed(1)} ${height} L${first[0].toFixed(1)} ${height} Z`;
  return { line, area };
}
