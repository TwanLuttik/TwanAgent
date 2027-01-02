import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { docGone, type DocRef } from "../client/docs";
import { explain } from "../lib/errors";
import { haptic } from "../platform/native";
import { RpcError } from "../protocol/connection";
import type { DocData } from "../protocol/types";
import { useClient } from "./useClient";

export type DocError = { kind: "gone" | "offline" | "failed"; text: string };

function failure(e: unknown): DocError {
  if (e instanceof RpcError) {
    if (e.transport) return { kind: "offline", text: e.message };
    if (e.code === "not_found") return { kind: "gone", text: "It may have been moved or deleted, or it isn't shared with this phone anymore." };
    if (e.code === "forbidden") return { kind: "gone", text: "This file can't be opened from your phone." };
    if (e.code === "unavailable") return { kind: "failed", text: e.message || "The file couldn't be read." };
  }
  return { kind: "failed", text: explain(e) };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A link that flaps doesn't reread a file that just arrived. */
const SETTLED = 30000;

/** Shows the copy read before at once and asks the host for the latest. */
export function useDoc(ref: DocRef) {
  const client = useClient();
  const [held] = useState(() => client.heldDoc(ref) ?? null);
  const [data, setData] = useState<DocData | null>(held);
  const [error, setError] = useState<DocError | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const turn = useRef(0);
  const readAt = useRef(0);

  const link = useSyncExternalStore(client.subscribe, () => {
    const s = client.getState();
    return s.hosts.find((h) => h.host.id === s.chat?.hostId)?.phase ?? "connecting";
  });
  const up = link === "online" || link === "relayed";

  const load = useCallback(async () => {
    const mine = ++turn.current;
    setLoading(true);
    try {
      // On a cold start the navigator opens the chat right after this screen mounts.
      if (!client.getState().chat) await wait(0);
      const d = await client.doc(ref);
      if (mine !== turn.current) return true;
      readAt.current = Date.now();
      setData(d);
      setError(null);
      return true;
    } catch (e) {
      if (mine !== turn.current) return false;
      readAt.current = 0;
      if (docGone(e)) setData(null);
      setError(failure(e));
      return false;
    } finally {
      if (mine === turn.current) setLoading(false);
    }
  }, [client, ref]);

  useEffect(() => {
    void load();
    return () => void turn.current++;
  }, [load]);

  // Catches up once the host is back.
  const was = useRef(up);
  useEffect(() => {
    const back = up && !was.current;
    was.current = up;
    if (back && Date.now() - readAt.current > SETTLED) void load();
  }, [up, load]);

  const retry = useCallback(() => {
    setError((e) => (data ? e : null));
    if (!up) client.resume();
    void load();
  }, [client, data, load, up]);

  const refresh = useCallback(async () => {
    haptic.light();
    setRefreshing(true);
    if (!up) client.resume();
    const [ok] = await Promise.all([load(), wait(500)]);
    setRefreshing(false);
    if (!ok) haptic.warn();
  }, [client, load, up]);

  // Still dialing isn't a failure yet.
  const waiting = !data && error?.kind === "offline" && link === "connecting";
  return { data, cached: !!held, error: waiting ? null : error, loading: loading || waiting, refreshing, refresh, retry };
}
