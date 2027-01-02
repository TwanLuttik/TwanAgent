import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { BLANK_CONFIG, settingsError, type SettingsStore } from "../client/settings";
import type { CaptainRef, HostView } from "../client/types";
import { haptic } from "../platform/native";
import type { CaptainSetup, RoutineSave, SettingsPatch } from "../protocol/types";
import { useToast } from "./useAction";
import { useClient, useClientState } from "./useClient";
import type { ModelSource } from "./useModelSettings";

export const reachable = (h: HostView | undefined) => h?.phase === "online" || h?.phase === "relayed";
/** Whether a host may offer settings. Relayed hosts are only known once asked. */
export const mayConfigure = (h: HostView | undefined) => !!h && h.settings !== "unsupported";

const never = () => () => {};

export type HostSetup = { host: HostView; setup: CaptainSetup | undefined; error: string; loading: boolean };

/** Projects and models of every reachable host. */
export function useSetups(enabled = true) {
  const client = useClient();
  const { hosts } = useClientState();
  const store: SettingsStore | undefined = client.settings;
  const [state, setState] = useState<Record<string, { error: string; loading: boolean }>>({});
  const [round, setRound] = useState(0);
  const asked = useRef(new Map<string, number>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const live = hosts.filter((h) => reachable(h) && mayConfigure(h)).map((h) => h.host.id).join("\n");
  useEffect(() => {
    if (!enabled || !store) return;
    const ids = live ? live.split("\n") : [];
    // A host that dropped away is asked again when it returns.
    for (const id of [...asked.current.keys()]) if (!ids.includes(id)) asked.current.delete(id);
    for (const id of ids) {
      if (asked.current.get(id) === round) continue;
      asked.current.set(id, round);
      setState((s) => ({ ...s, [id]: { error: "", loading: true } }));
      store.setup(id).then(
        () => alive.current && setState((s) => ({ ...s, [id]: { error: "", loading: false } })),
        (e) => alive.current && setState((s) => ({ ...s, [id]: { error: settingsError(e), loading: false } })),
      );
    }
  }, [enabled, store, live, round]);

  const list: HostSetup[] = hosts.map((host) => {
    const id = host.host.id;
    const s = state[id];
    return { host, setup: mayConfigure(host) ? store?.heldSetup(id) : undefined, error: s?.error ?? "", loading: reachable(host) && mayConfigure(host) && (s ? s.loading : enabled) };
  });
  const reload = useCallback(() => setRound((n) => n + 1), []);
  return { list, reload };
}

/** One captain's settings, refreshed on open, on reconnect, and on return to the app. */
export function useConfig(target: CaptainRef, focused: boolean) {
  const client = useClient();
  const state = useClientState();
  const toast = useToast();
  const store: SettingsStore | undefined = client.settings;
  const id = target.captain.id;
  const listed = state.captains.find((r) => r.captain.id === id);
  const hostId = listed?.hostId ?? target.hostId;
  const host = state.hosts.find((h) => h.host.id === hostId);
  const online = reachable(host);
  const read = useCallback(() => store?.view(id) ?? BLANK_CONFIG, [store, id]);
  const view = useSyncExternalStore(store?.subscribe ?? never, read);

  const load = useCallback(() => store?.load(hostId, id) ?? Promise.resolve(), [store, hostId, id]);
  const was = useRef(false);
  useEffect(() => {
    if (!online) {
      was.current = false;
      return;
    }
    // Subpages share what the overview just loaded.
    if (!was.current && (focused || !store?.view(id).config)) void load();
    if (focused) was.current = true;
  }, [online, focused, load, store, id]);
  // A relayed host taken for too old gets asked again.
  const again = online && focused && view.old && !view.loading && host?.settings === "unknown";
  useEffect(() => {
    if (again) void load();
  }, [again, load]);
  useEffect(() => {
    if (!online || !focused) return;
    const sub = AppState.addEventListener("change", (s) => s === "active" && void load());
    return () => sub.remove();
  }, [online, focused, load]);

  const act = useMemo(() => {
    const told = new WeakSet<Promise<void>>();
    const now = (p: Promise<void>) => {
      if (told.has(p)) return;
      told.add(p);
      p.catch((e) => {
        haptic.error();
        toast(`Not saved. ${settingsError(e)}`);
      });
    };
    const s = store!;
    return {
      /** Shows the change at once and undoes it if the host refuses. */
      change: (p: SettingsPatch) => now(s.update(hostId, id, p)),
      /** Rejects on failure, for text saved on purpose. */
      save: (p: SettingsPatch) => s.update(hostId, id, p, false),
      saveMemory: (text: string, memoryId?: string) => s.saveMemory(hostId, id, text, memoryId),
      forget: (memoryId: string) => now(s.forget(hostId, id, memoryId)),
      saveRoutine: (r: RoutineSave) => s.saveRoutine(hostId, id, r),
      toggleRoutine: (routineId: string, on: boolean) => now(s.toggleRoutine(hostId, id, routineId, on)),
      deleteRoutine: (routineId: string) => now(s.deleteRoutine(hostId, id, routineId)),
      runRoutine: (routineId: string) => s.runRoutine(hostId, id, routineId),
      loadTools: () => void s.loadTools(hostId, id),
      dropDoubt: (kind: "memory" | "routine") => s.dropDoubt?.(id, kind),
    };
  }, [store, hostId, id, toast]);

  const models = useMemo<ModelSource>(() => ({
    load: (force) => store?.loadModel?.(hostId, id, force) ?? Promise.resolve(),
    set: (c) => store!.setModel(hostId, id, c),
  }), [store, hostId, id]);

  const chat = state.chat?.captainId === id ? state.chat : null;
  return { view, act, load, models, host, hostId, online, chat, listed: listed?.captain, old: !store || (view.old && !again) || host?.settings === "unsupported" };
}

export type ConfigActions = ReturnType<typeof useConfig>["act"];

/** An explicit save with its own busy and error state. */
export function useSave() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const run = useCallback(async (fn: () => Promise<unknown>) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
      haptic.success();
      return true;
    } catch (e) {
      haptic.error();
      setError(settingsError(e));
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => setError(""), []);
  return { busy, error, run, clear };
}
