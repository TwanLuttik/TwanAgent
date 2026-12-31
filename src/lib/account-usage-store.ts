import { useSyncExternalStore } from "react";
import { accountUsageIsFresh, parseAccountUsage, type AccountUsage } from "./account-usage";
import * as api from "./tauri";

export type AccountUsageSnapshot = {
  usage: AccountUsage | null;
  /** True only until the first snapshot. Later polls keep the last bars. */
  loading: boolean;
};

type ProviderId = "xai" | "anthropic" | "minimax" | "openai";

const PROVIDERS: {
  id: ProviderId;
  loadCached: () => Promise<api.ApiAccountUsage | null>;
  load: () => Promise<api.ApiAccountUsage>;
}[] = [
  { id: "xai", loadCached: api.xaiAccountUsageCached, load: api.xaiAccountUsage },
  { id: "anthropic", loadCached: api.accountUsageCached, load: api.accountUsage },
  { id: "minimax", loadCached: api.minimaxAccountUsageCached, load: api.minimaxAccountUsage },
  { id: "openai", loadCached: api.openaiAccountUsageCached, load: api.openaiAccountUsage },
];

const EMPTY: AccountUsageSnapshot = { usage: null, loading: true };
const EMPTY_LOGINS: ClaudeLoginsSnapshot = { usages: [], loading: true };
const POLL_MS = 60_000;

const snapshots = new Map<ProviderId, AccountUsageSnapshot>(
  PROVIDERS.map((provider) => [provider.id, EMPTY]),
);
let claudeLogins: ClaudeLoginsSnapshot = EMPTY_LOGINS;
const listeners = new Set<() => void>();
let pollTimer = 0;
let watchingVisibility = false;
let refreshSeen = 0;

function emit() {
  for (const listener of listeners) listener();
}

function current(id: ProviderId): AccountUsageSnapshot {
  return snapshots.get(id) ?? EMPTY;
}

function publish(id: ProviderId, next: AccountUsageSnapshot) {
  const previous = current(id);
  if (previous.usage === next.usage && previous.loading === next.loading) return;
  snapshots.set(id, next);
  emit();
}

function parseClaudeLogins(raw: unknown): AccountUsage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = parseAccountUsage(item);
    return parsed ? [parsed] : [];
  });
}

/** Bumped by each live report, so a poll that started earlier cannot undo it. */
let liveReports = 0;

/** Show the limits a running chat just reported. */
function readLiveClaudeLimits() {
  const report = ++liveReports;
  void Promise.all([api.claudeAccountsUsageCached(), api.accountUsageCached()])
    .then(([rows, row]) => {
      if (report !== liveReports) return;
      const usages = parseClaudeLogins(rows);
      if (usages.length > 0) {
        claudeLogins = { usages, loading: false };
        emit();
      }
      const usage = row ? parseAccountUsage(row) : null;
      if (usage?.connected) publish("anthropic", { usage, loading: false });
    })
    .catch(() => undefined);
}

function reloadClaudeLogins() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  void api
    .claudeAccountsUsageCached()
    .then((rows) => {
      const cached = parseClaudeLogins(rows);
      if (cached.length === 0 || claudeLogins.usages.length > 0) return;
      claudeLogins = { usages: cached, loading: false };
      emit();
    })
    .catch(() => undefined);
  const report = liveReports;
  void api
    .claudeAccountsUsage()
    .then((rows) => {
      if (report !== liveReports) return readLiveClaudeLimits();
      const usages = parseClaudeLogins(rows);
      if (usages.length === 0 && claudeLogins.usages.length > 0) return;
      if (usages === claudeLogins.usages && !claudeLogins.loading) return;
      claudeLogins = { usages, loading: false };
      emit();
    })
    .catch(() => {
      if (!claudeLogins.loading) return;
      claudeLogins = { usages: claudeLogins.usages, loading: false };
      emit();
    });
}

function reload(id: ProviderId, load: () => Promise<api.ApiAccountUsage>) {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const previous = current(id);
  if (!previous.usage) publish(id, { usage: null, loading: true });
  const report = liveReports;
  void load()
    .then((row) => {
      if (id === "anthropic" && report !== liveReports) return readLiveClaudeLimits();
      const next = parseAccountUsage(row);
      const shown = current(id).usage;
      // One failed poll must not hide an account we already showed.
      if (next && !next.connected && shown?.connected) {
        publish(id, { usage: shown, loading: false });
        return;
      }
      publish(id, { usage: next, loading: false });
    })
    .catch(() => {
      publish(id, { usage: current(id).usage, loading: false });
    });
}

/**
 * Start the Grok, Claude, MiniMax, and GPT allowance checks. Safe to call more than once.
 * The poll is not tied to a component, so opening or closing settings cannot stop it.
 */
export function startAccountUsage() {
  if (typeof window === "undefined") return;
  // React strict mode mounts twice. The first call already owns the poll.
  if (pollTimer) return;
  for (const provider of PROVIDERS) {
    void provider
      .loadCached()
      .then((row) => {
        const cached = row ? parseAccountUsage(row) : null;
        const shown = current(provider.id).usage;
        // A stale cache is not painted. The live fetch below replaces it.
        if (!shown?.connected && cached?.connected && accountUsageIsFresh(cached)) {
          publish(provider.id, { usage: cached, loading: false });
        }
      })
      .catch(() => undefined);
    reload(provider.id, provider.load);
  }
  reloadClaudeLogins();
  void api.onClaudeLimits(readLiveClaudeLimits).catch(() => undefined);
  pollTimer = window.setInterval(() => {
    for (const provider of PROVIDERS) reload(provider.id, provider.load);
    reloadClaudeLogins();
  }, POLL_MS);
  if (watchingVisibility) return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    for (const provider of PROVIDERS) reload(provider.id, provider.load);
    reloadClaudeLogins();
  });
}

/** Ask for a fresh allowance without resetting the poll. A repeat tick is ignored. */
export function refreshAccountUsage(tick: number) {
  if (!pollTimer) startAccountUsage();
  if (tick === refreshSeen) return;
  refreshSeen = tick;
  for (const provider of PROVIDERS) reload(provider.id, provider.load);
  reloadClaudeLogins();
}

export type ClaudeLoginsSnapshot = {
  usages: AccountUsage[];
  loading: boolean;
};

/** Every Claude login, including a saved Pro account that is not the one in use. */
export function useClaudeAccountUsages(): ClaudeLoginsSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => claudeLogins,
    () => EMPTY_LOGINS,
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAccountUsage(id: ProviderId): AccountUsageSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => current(id),
    () => EMPTY,
  );
}
