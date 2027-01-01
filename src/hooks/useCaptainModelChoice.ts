import { useEffect, useState } from "react";
import * as api from "../lib/tauri";

/** Providers a server project has keys for. Null for a local project or while unknown. */
export function useServerProviders(home: string, remote: boolean, known?: readonly string[] | null): readonly string[] | null {
  const [found, setFound] = useState<{ home: string; providers: string[] } | null>(null);
  const ask = remote && Boolean(home) && !known;
  useEffect(() => {
    if (!ask) return;
    let gone = false;
    api.workspaceRemote(home).then(
      (row) => !gone && setFound({ home, providers: row?.providers ?? [] }),
      () => undefined,
    );
    return () => {
      gone = true;
    };
  }, [home, ask]);
  if (!remote) return null;
  return known ?? (found?.home === home ? found.providers : null);
}

/** The model stored on a captain's conversation. Null while it loads. */
export function useStoredCaptainModel(id: string, home: string, listed: string): string | null {
  const [read, setRead] = useState<{ id: string; model: string } | null>(null);
  useEffect(() => {
    if (!id || !home || listed) return;
    let gone = false;
    api.getConversation(home, id, undefined, true).then(
      (row) => !gone && setRead({ id, model: row.model?.trim() ?? "" }),
      () => !gone && setRead({ id, model: "" }),
    );
    return () => {
      gone = true;
    };
  }, [id, home, listed]);
  if (listed) return listed;
  return read?.id === id ? read.model : null;
}
