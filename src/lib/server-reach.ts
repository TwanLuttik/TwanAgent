import type { ServerInstallStatus } from "./tauri";

/** How often to ask whether a saved server still answers. This is a port check, not an SSH login. */
export const SERVER_REACH_MS = 20_000;

export type ServerReach = {
  online: boolean;
  /** Last full install read. Empty until SSH has reported version and pairing. */
  status: ServerInstallStatus | null;
};

type ReachMap = Record<string, ServerReach>;

let byId: ReachMap = {};
const listeners = new Set<() => void>();

function publish(next: ReachMap) {
  byId = next;
  for (const listener of listeners) listener();
}

export function serverReachSnapshot(): ReachMap {
  return byId;
}

export function subscribeServerReach(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Keep the last install read and only change whether the machine answers. */
export function withReach(row: ServerReach | undefined, online: boolean): ServerReach {
  return { online, status: row?.status ? { ...row.status, online } : null };
}

export function rememberServerReach(id: string, online: boolean) {
  const current = byId[id];
  if (current && current.online === online && (current.status == null || current.status.online === online)) return;
  publish({ ...byId, [id]: withReach(current, online) });
}

/** What the servers screen paints. A saved read stays up while a new SSH check is still running. */
export function shownInstall(
  local: ServerInstallStatus | "checking" | "copying" | undefined,
  cached: ServerReach | undefined,
): ServerInstallStatus | "checking" | "copying" | undefined {
  if (local === "copying") return "copying";
  if (local && local !== "checking") return cached ? { ...local, online: cached.online } : local;
  if (cached?.status) return { ...cached.status, online: cached.online };
  return local;
}

export function rememberServerStatus(id: string, status: ServerInstallStatus) {
  publish({ ...byId, [id]: { online: status.online, status } });
}

export function forgetServerReach(id: string) {
  if (!(id in byId)) return;
  const next = { ...byId };
  delete next[id];
  publish(next);
}

/** Drop servers that are no longer saved. A removed row must not stay Up. */
export function pruneServerReach(ids: readonly string[]) {
  const keep = new Set(ids);
  let changed = false;
  const next: ReachMap = {};
  for (const [id, row] of Object.entries(byId)) {
    if (!keep.has(id)) {
      changed = true;
      continue;
    }
    next[id] = row;
  }
  if (changed) publish(next);
}

/** The dot on a server row. A port check already in hand beats a screen that has not finished SSH. */
export function serverReachView(
  status: { online: boolean } | "checking" | "copying" | undefined,
  watched: boolean | null,
): { label: "Up" | "Down" | "Checking"; online: boolean | null } {
  if (watched === true) return { label: "Up", online: true };
  if (watched === false) return { label: "Down", online: false };
  if (status && status !== "checking" && status !== "copying") {
    return status.online ? { label: "Up", online: true } : { label: "Down", online: false };
  }
  return { label: "Checking", online: null };
}

export type ReachApi = {
  listAgentServers: () => Promise<{ id: string }[]>;
  agentServerOnline: (id: string) => Promise<boolean>;
};

/**
 * Ask every saved server if its SSH port answers, then repeat.
 * A hidden window waits. Opening the servers screen reads the last answer instead of starting at Checking.
 */
export function startServerReachWatch(api: ReachApi, intervalMs = SERVER_REACH_MS): () => void {
  let stop = false;
  let timer = 0;
  let running = false;

  async function pull() {
    if (stop || running || (typeof document !== "undefined" && document.hidden)) return;
    running = true;
    try {
      const rows = await api.listAgentServers();
      if (stop) return;
      await Promise.all(
        rows.map(async (row) => {
          try {
            const online = await api.agentServerOnline(row.id);
            if (!stop) rememberServerReach(row.id, online);
          } catch {
            if (!stop) rememberServerReach(row.id, false);
          }
        }),
      );
      if (!stop) pruneServerReach(rows.map((row) => row.id));
    } catch {
      // The next pass tries again. A failed list is not "every server is down".
    } finally {
      running = false;
    }
  }

  function arm() {
    void pull();
    timer = window.setTimeout(arm, intervalMs);
  }

  function onVisible() {
    if (typeof document !== "undefined" && document.hidden) return;
    window.clearTimeout(timer);
    arm();
  }

  arm();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  return () => {
    stop = true;
    window.clearTimeout(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}
