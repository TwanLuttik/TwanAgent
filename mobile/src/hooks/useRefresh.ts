import { useCallback, useEffect, useRef, useState } from "react";
import { haptic } from "../platform/native";
import { useClient } from "./useClient";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Pull to refresh. `resync` also reloads the open chat. */
export function useRefresh(resync = false) {
  const client = useClient();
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
    if (resync) client.resume();
    await Promise.all([Promise.race([client.refresh().catch(() => {}), wait(5000)]), wait(600)]);
    if (alive.current) setRefreshing(false);
  }, [client, resync]);
  return { refreshing, refresh };
}
