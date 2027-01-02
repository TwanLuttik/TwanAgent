import { useCallback, useEffect, useRef, useState } from "react";
import { explain } from "../lib/errors";
import { preview } from "../lib/models";
import { haptic } from "../platform/native";
import type { ModelChange, ModelGroup, ModelSettings } from "../protocol/types";
import { useToast } from "./useAction";
import { useClient } from "./useClient";

export type ModelControls = {
  now: ModelSettings;
  groups: ModelGroup[] | undefined;
  loadError: string;
  /** Why the last change failed. */
  error: string;
  clearError: () => void;
  saving: boolean;
  reload: () => void;
  change: (c: ModelChange) => void;
};

/** The open captain's model settings, or null when its host can't change them. */
export function useModelSettings(key: string, stored: ModelSettings | undefined, live: boolean): ModelControls | null {
  const client = useClient();
  const toast = useToast();
  // A client kept across a dev reload may predate these methods.
  const offered = !!stored && typeof client.models === "function";
  const [groups, setGroups] = useState(() => (offered ? client.heldModels() : undefined));
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const clearError = useCallback(() => setError(""), []);
  const [ahead, setAhead] = useState<ModelSettings | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  const latest = useRef({ key, stored, groups, ahead });
  latest.current = { key, stored, groups, ahead: latest.current.key === key ? latest.current.ahead : null };

  const reload = useCallback(() => {
    setLoadError("");
    client.models().then(
      (g) => latest.current.key === key && setGroups(g),
      (e) => latest.current.key === key && setLoadError(explain(e)),
    );
  }, [client, key]);

  useEffect(() => {
    setGroups(offered ? client.heldModels() : undefined);
    setAhead(null);
    setLoadError("");
    if (offered && live) reload();
  }, [client, offered, live, reload]);

  const change = useCallback(
    (c: ModelChange) => {
      const l = latest.current;
      const base = l.ahead ?? l.stored;
      if (!base) return;
      const next = preview(l.groups, base, c);
      // Send what is shown, so the host stores exactly that.
      const ask: ModelChange = { model: c.model, ...(next.effort ? { effort: next.effort } : {}), ...(next.context_window ? { context_window: next.context_window } : {}) };
      l.ahead = next;
      setError("");
      setAhead(next);
      waiting.current++;
      queue.current = queue.current.then(async () => {
        try {
          if (latest.current.key === key) await client.setModel(ask);
        } catch (e) {
          haptic.error();
          toast(explain(e));
          setError(explain(e));
          if (latest.current.key === key) reload();
        } finally {
          if (--waiting.current === 0) {
            latest.current.ahead = null;
            setAhead(null);
          }
        }
      });
    },
    [client, key, reload, toast],
  );

  if (!offered || !stored) return null;
  return { now: ahead ?? stored, groups, loadError, error, clearError, saving: !!ahead, reload, change };
}
