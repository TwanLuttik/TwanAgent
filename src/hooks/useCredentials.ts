import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { openCredentialPrompts, startCredentialPrompts, subscribeCredentialPrompts } from "../lib/credential-store";
import type { Credential, CredentialPrompt } from "../lib/credentials";
import { listCredentials, onCredentialsChanged } from "../lib/tauri";

export function useCredentialPrompts(): CredentialPrompt[] {
  useEffect(startCredentialPrompts, []);
  return useSyncExternalStore(subscribeCredentialPrompts, openCredentialPrompts, openCredentialPrompts);
}

export function useChatCredentialPrompts(chatId: string): CredentialPrompt[] {
  const all = useCredentialPrompts();
  return useMemo(() => (chatId ? all.filter((row) => row.chat === chatId) : []), [all, chatId]);
}

/** Saved credentials, kept current. `rows` is null until the first read. */
export function useCredentials() {
  const [rows, setRows] = useState<Credential[] | null>(null);
  const [error, setError] = useState("");
  const reload = useCallback(
    () =>
      listCredentials().then(
        (next) => {
          setRows(next);
          setError("");
        },
        (e) => {
          setRows((prev) => prev ?? []);
          setError(String(e));
        },
      ),
    [],
  );
  useEffect(() => {
    void reload();
    const stop = onCredentialsChanged(() => void reload()).catch(() => () => undefined);
    return () => void stop.then((fn) => fn());
  }, [reload]);
  return { rows, error, reload };
}
