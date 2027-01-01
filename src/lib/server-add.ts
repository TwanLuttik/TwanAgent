import type { AgentServer, HostCheck, LanHost, RecognizedHost, ServerEvidence, ServerInspection, VersionPreview } from "./tauri";

export type SavedServer = { id: string; host: string; port: number };

/** The row for the address being added. The server already open in the list is not it. */
export function serverForAdd<T extends SavedServer>(saved: T[], address: string, port: number): T | null {
  const host = address.trim().toLowerCase();
  return saved.find((row) => row.host.toLowerCase() === host && row.port === port) ?? null;
}

/**
 * The first list load may select a saved server. That must not replace a server
 * chosen while adding, and a late list must not put the old row back.
 */
export function selectedAfterReload(step: string, current: string | null, rows: { id: string }[]): string | null {
  if (step !== "list") return current;
  if (current && rows.some((row) => row.id === current)) return current;
  return rows[0]?.id ?? null;
}

export function hostLabel(row: { host: string; port: number }): string {
  return row.port === 22 ? row.host : `${row.host}:${row.port}`;
}

export function loginLabel(row: { user: string; host: string; port: number }): string {
  return `${row.user}@${hostLabel(row)}`;
}

export function validPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw.trim())) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

/** Split a pasted `ssh user@host:port` into its parts. `<machine>@orb` stays one host. */
export function parseAddress(raw: string): { host: string; user?: string; port?: number } {
  let text = raw.trim().replace(/^ssh:\/\//i, "");
  let port: number | undefined;
  if (/^ssh\s+/i.test(text)) {
    const words = text.split(/\s+/).slice(1);
    const flag = words.indexOf("-p");
    if (flag >= 0) {
      port = validPort(words[flag + 1] ?? "") ?? undefined;
      words.splice(flag, 2);
    }
    text = words.find((word) => !word.startsWith("-")) ?? "";
  }
  const withPort = /^([^:]+):(\d{1,5})$/.exec(text);
  if (withPort) {
    const parsed = validPort(withPort[2]);
    if (parsed) {
      text = withPort[1];
      port = parsed;
    }
  }
  let user: string | undefined;
  const at = text.indexOf("@");
  if (at > 0 && !(text.endsWith("@orb") && at === text.length - 4)) {
    user = text.slice(0, at);
    text = text.slice(at + 1);
  }
  return { host: text, ...(user ? { user } : {}), ...(port ? { port } : {}) };
}

export function versionText(raw: string): string {
  return raw.replace(/^twanagent-server\s+/, "").replace(/\0/g, "").trim();
}

export type MachineKind = { icon: string; place: string };

function ipv4(host: string): number[] | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
  return parts?.every((part) => part <= 255) ? parts : null;
}

/** Tailscale hands out addresses in 100.64.0.0/10. */
function tailscaleAddress(host: string): boolean {
  const ip = ipv4(host);
  return ip ? ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127 : /^fd7a:115c:a1e0:/i.test(host);
}

export function machineKind(host: string, label = ""): MachineKind {
  if (host.endsWith("@orb") || label.includes("OrbStack")) return { icon: "desktopcomputer", place: "OrbStack" };
  if (label.includes("Tailscale") || tailscaleAddress(host) || host.endsWith(".ts.net")) return { icon: "globe", place: "Tailscale" };
  if (label === "Gateway") return { icon: "cable.connector", place: "Gateway" };
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(host) || host.endsWith(".local") || host === "localhost") {
    return { icon: "server.rack", place: "Local network" };
  }
  return { icon: "cloud.server", place: "Remote" };
}

export type FoundMachine = {
  host: string;
  port: number;
  title: string;
  named: boolean;
  kind: MachineKind;
  /** The network a local address is on, such as `192.168.1.0/24`. Empty for other machines. */
  subnet: string;
  os: string;
  /** A saved server at this address, or one whose host key answered here. */
  saved: AgentServer | null;
  /** `saved` is stored under another address. */
  moved: boolean;
};

/** Discovered machines for the picker. When moving a server, likely matches come first. */
export function foundMachines(
  found: LanHost[],
  saved: AgentServer[],
  recognized: RecognizedHost[],
  moving: AgentServer | null,
  query = "",
): FoundMachine[] {
  const rows = found.map((row): FoundMachine => {
    const port = row.port || 22;
    const here = serverForAdd(saved, row.host, port);
    const hit = here ? null : recognized.find((item) => item.host === row.host && item.port === port);
    const twin = hit ? (saved.find((item) => item.id === hit.server_id) ?? null) : null;
    const named = row.label !== row.host;
    const ip = ipv4(row.host);
    let kind = machineKind(row.host, row.label);
    if (row.os) kind = { icon: "globe", place: "Tailscale" };
    else if (row.subnet && kind.place === "Remote") kind = { icon: "server.rack", place: "Local network" };
    const local = kind.place === "Local network" || kind.place === "Gateway";
    return {
      host: row.host,
      port,
      title: named ? row.label.replace(/ · OrbStack$/, "") : row.host,
      named,
      kind,
      subnet: local && ip ? row.subnet || `${ip[0]}.${ip[1]}.${ip[2]}.0/24` : "",
      os: row.os ?? "",
      saved: here ?? twin,
      moved: Boolean(twin),
    };
  });
  const rank = (row: FoundMachine) => {
    if (moving) {
      if (row.moved && row.saved?.id === moving.id) return 0;
      if (row.saved) return 3;
    } else if (row.moved) return 0;
    else if (row.saved) return 3;
    return row.named ? 1 : 2;
  };
  const needle = query.trim().toLowerCase();
  const exact = rows.some((row) => row.host.toLowerCase() === needle);
  return rows
    .filter(
      (row) =>
        !needle ||
        exact ||
        [row.host, row.title, row.saved?.name ?? "", row.kind.place].some((text) => text.toLowerCase().includes(needle)),
    )
    .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, undefined, { numeric: true }));
}

export type MachineGroup = {
  id: string;
  title: string;
  /** Shown beside the title in a fixed-width face. */
  range: string;
  icon: string;
  rows: FoundMachine[];
};

const GROUP_ORDER = ["match", "tailscale", "subnet", "local", "orbstack", "remote"];

function groupOf(row: FoundMachine, moving: AgentServer | null): Omit<MachineGroup, "rows"> {
  if (moving && row.moved && row.saved?.id === moving.id) return { id: "match", title: "Likely match", range: "", icon: "checkmark.circle.fill" };
  if (row.subnet) return { id: `subnet:${row.subnet}`, title: "Local network", range: row.subnet, icon: "server.rack" };
  switch (row.kind.place) {
    case "Tailscale":
      return { id: "tailscale", title: "Tailscale", range: "", icon: row.kind.icon };
    case "OrbStack":
      return { id: "orbstack", title: "OrbStack", range: "", icon: row.kind.icon };
    case "Remote":
      return { id: "remote", title: "Remote", range: "", icon: row.kind.icon };
    default:
      return { id: "local", title: "Local network", range: "", icon: "server.rack" };
  }
}

/** Splits the picker into Tailscale, one group per subnet, and the rest. Rows keep their order. */
export function groupMachines(rows: FoundMachine[], moving: AgentServer | null = null): MachineGroup[] {
  const groups = new Map<string, MachineGroup>();
  for (const row of rows) {
    const group = groupOf(row, moving);
    const held = groups.get(group.id);
    if (held) held.rows.push(row);
    else groups.set(group.id, { ...group, rows: [row] });
  }
  const rank = (group: MachineGroup) => GROUP_ORDER.indexOf(group.id.split(":")[0]);
  const sorted = [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || a.range.localeCompare(b.range, undefined, { numeric: true }),
  );
  const other = groups.get("local");
  if (other && sorted.some((group) => group.range)) other.title = "Other local machines";
  return sorted;
}

export function evidenceText(evidence: ServerEvidence | null): string {
  if (evidence === "identity") return "Its server ID matches the one saved here.";
  if (evidence === "pairing") return "It still holds the pairing from this computer.";
  if (evidence === "host_key") return "Its SSH host key and user match.";
  return "";
}

export function osLabel(os: string, arch = ""): string {
  const lower = os.toLowerCase();
  const name = lower.includes("darwin") ? "macOS" : /windows|mingw|msys/.test(lower) ? "Windows" : os;
  return [name, arch].filter(Boolean).join(" · ");
}

/** A native Windows host. It pairs after the install. */
export function isWindowsHost(os: string): boolean {
  return os.trim().toLowerCase() === "windows";
}

/** The saved row after an install. A Windows host that was added unpaired is paired by then. */
export function afterInstall<T extends { paired?: boolean }>(server: T, os: string, status: { paired?: boolean }): T {
  return isWindowsHost(os) && !server.paired && status.paired ? { ...server, paired: true } : server;
}

export function hasProgram(found: ServerInspection): boolean {
  return found.presence === "running" || found.presence === "stopped";
}

export function presenceView(found: ServerInspection): { tone: "ok" | "warn" | "muted" | "accent"; title: string; text: string } {
  const version = versionText(found.status.version);
  const named = version && version !== "unknown" ? `TwanAgent ${version}` : "TwanAgent";
  switch (found.presence) {
    case "running":
      return { tone: "ok", title: `${named} is running`, text: "A TwanAgent server is already up on this machine." };
    case "stopped":
      return { tone: "ok", title: `${named} is installed`, text: "It is not running right now. Connecting starts it." };
    case "broken":
      return { tone: "warn", title: "TwanAgent is damaged here", text: "The installed program is incomplete. Reinstalling replaces it and keeps its data." };
    case "elsewhere":
      return {
        tone: "warn",
        title: "TwanAgent was found in another place",
        text: found.elsewhere
          ? `Found at ${found.elsewhere}. This app runs it from ~/.twanagent/bin, so it needs its own copy there.`
          : "A TwanAgent process is running, but not from ~/.twanagent/bin. This app needs its own copy there.",
      };
    case "leftover":
      return { tone: "warn", title: "TwanAgent data is here, the program is not", text: "Installing again picks up the data left on this machine." };
    default:
      return { tone: "muted", title: "No TwanAgent server here yet", text: "Installing copies the program into ~/.twanagent on this machine." };
  }
}

export type Review =
  /** A server not saved before. */
  | { kind: "new" }
  /** This exact server is already saved at this address. */
  | { kind: "saved"; server: AgentServer }
  /** A saved server answered at a new address. */
  | { kind: "moved"; server: AgentServer; savedOnline: boolean }
  /** Another, different server is saved at this address. */
  | { kind: "taken"; server: AgentServer }
  /** Moving `server` here. */
  | { kind: "move"; server: AgentServer; verdict: "same" | "different" | "unknown"; confirm: boolean };

export function reviewOf(found: ServerInspection, moving: AgentServer | null): Review {
  if (moving) {
    if (found.occupant) return { kind: "taken", server: found.occupant };
    if (found.known?.same_address) return { kind: "taken", server: found.known.server };
    const check = found.check;
    return { kind: "move", server: moving, verdict: check?.verdict ?? "unknown", confirm: check?.needs_confirmation ?? true };
  }
  if (found.known?.same_address) return { kind: "saved", server: found.known.server };
  if (found.occupant) return { kind: "taken", server: found.occupant };
  if (found.known) return { kind: "moved", server: found.known.server, savedOnline: found.known.saved_online };
  return { kind: "new" };
}

/** A friendly first name for a new server. */
export function suggestedName(found: { hostname: string }, host: string, label = ""): string {
  const clean = (label && label !== host && label !== "Gateway" ? label : found.hostname).replace(/ · OrbStack$/, "").trim();
  return (clean || host.replace(/@orb$/, "")).slice(0, 80);
}

/** Keys to preselect. Ones already on the server are left alone. */
export function initialKeys<T extends string>(available: T[], onServer: string[]): T[] {
  return available.filter((id) => !onServer.includes(id));
}

export function keySourceText(source: HostCheck["key"]["source"], here: string): string {
  if (source === "orbstack") return "OrbStack's own host key";
  if (source === "this_computer") return `the host key of ${here}`;
  return `the key saved in ~/.ssh/known_hosts on ${here}`;
}

/** The command that prints a host's fingerprint from a trusted place. */
export function fingerprintCommand(host: string, keyType: string): { where: "here" | "there"; command: string } | null {
  if (host.endsWith("@orb")) return { where: "here", command: "ssh-keygen -lf ~/.orbstack/ssh/known_hosts" };
  const kind = keyType === "ssh-ed25519" ? "ed25519" : keyType === "ssh-rsa" ? "rsa" : keyType.startsWith("ecdsa-") ? "ecdsa" : "";
  return kind ? { where: "there", command: `ssh-keygen -lf /etc/ssh/ssh_host_${kind}_key.pub` } : null;
}

export function previewView(found: VersionPreview): { tone: "ok" | "warn" | "muted"; title: string; text: string } {
  const system = osLabel(found.os, found.arch);
  const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
  if (found.presence === "installed") {
    const version = versionText(found.status.version);
    const next = found.status.update ? versionText(found.status.available ?? "") : "";
    return {
      tone: "ok",
      title: version && version !== "unknown" ? `TwanAgent ${version} is installed` : "TwanAgent is installed, version unknown",
      text: join(system, next ? `${next} is available` : ""),
    };
  }
  if (found.presence === "broken") return { tone: "warn", title: "TwanAgent is damaged here", text: join(system, "It can be reinstalled in the next step") };
  if (found.install_blocker) {
    const why = found.install_blocker.charAt(0).toUpperCase() + found.install_blocker.slice(1);
    return { tone: "warn", title: "TwanAgent is not installed", text: why };
  }
  const offer = versionText(found.installable);
  return { tone: "muted", title: "TwanAgent is not installed", text: join(system, offer ? `${offer} can be installed` : "") };
}

export function shortIdentity(id: string): string {
  return id ? `${id.slice(0, 4)}-${id.slice(4, 8)}-${id.slice(8, 12)}` : "";
}
