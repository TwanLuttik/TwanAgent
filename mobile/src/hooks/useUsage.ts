import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import type { CaptainClient } from "../client/types";
import type { UsageParams } from "../lib/stack";
import { haptic } from "../platform/native";
import { useClient, useClientState } from "./useClient";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cached usage. Stale parts refresh while the screen is open; nothing here depends on the chosen range. */
export function useUsage() {
  const client = useClient();
  const state = useClientState();
  const cache = client.usage;
  const usage = useSyncExternalStore(cache.subscribe, cache.getState);
  const desk = state.hosts.find((h) => h.host.kind === "desktop");
  const online = desk?.phase === "online";
  const support = state.usageSupport;

  useEffect(() => {
    if (!online || support !== "supported") return;
    const check = () => void cache.ensure();
    check();
    const t = setInterval(() => AppState.currentState === "active" && check(), 60000);
    const sub = AppState.addEventListener("change", (s) => s === "active" && check());
    return () => {
      clearInterval(t);
      sub.remove();
    };
  }, [cache, online, support]);

  const [refreshing, setRefreshing] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const refresh = useCallback(async () => {
    haptic.light();
    setRefreshing(true);
    const up = () => client.getState().hosts.some((h) => h.host.kind === "desktop" && h.phase === "online");
    const job = (async () => {
      if (!up()) await client.refresh().catch(() => {});
      if (up() && client.getState().usageSupport === "supported") await cache.refresh();
    })();
    await Promise.all([Promise.race([job, wait(8000)]), wait(600)]);
    if (alive.current) setRefreshing(false);
  }, [client, cache]);

  return { usage, support, desk, online, refreshing, refresh };
}

type Choice = Required<Pick<UsageParams, "tab" | "range" | "metric" | "by">>;
const chosen = new WeakMap<CaptainClient, Choice>();

/** The tab, range, and metric picked last, for as long as the app runs. */
export function useUsageChoice(start: UsageParams) {
  const client = useClient();
  const [choice, setChoice] = useState<Choice>(() => {
    const base: Choice = chosen.get(client) ?? { tab: "history", range: "30d", metric: "usd", by: "models" };
    return { tab: start.tab ?? base.tab, range: start.range ?? base.range, metric: start.metric ?? base.metric, by: start.by ?? base.by };
  });
  const pick = useCallback((patch: Partial<Choice>) => {
    setChoice((c) => {
      const next = { ...c, ...patch };
      chosen.set(client, next);
      return next;
    });
  }, [client]);
  return [choice, pick] as const;
}
