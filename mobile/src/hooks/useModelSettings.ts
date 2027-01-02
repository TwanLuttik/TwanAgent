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

/** Where a captain's model is read and changed outside its chat. Keep it stable. */
export type ModelSource = { load: (force: boolean) => Promise<unknown>; set: (c: ModelChange) => Promise<unknown> };

/**
 * The open captain's model settings, or null when its host can't change them.
 * With `source`, `held` carries the catalog and its load error.
 */
export function useModelSettings(key: string, stored: ModelSettings | undefined, live: boolean, source?: ModelSource, held?: { groups: ModelGroup[] | undefined; error: string }): ModelControls | null {
  const client = useClient();
  const toast = useToast();
  // A client kept across a dev reload may predate these methods.
  const offered = !!stored && (!!source || typeof client.models === "function");
  const [fetched, setGroups] = useState(() => (offered && !source ? client.heldModels() : undefined));
  const [failed, setLoadError] = useState("");
  const groups = source ? held?.groups : fetched;
  const loadError = source ? (held?.error ?? "") : failed;
  const [error, setError] = useState("");
  const clearError = useCallback(() => setError(""), []);
  const [ahead, setAhead] = useState<ModelSettings | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const waiting = useRef(0);
  const latest = useRef({ key, stored, groups, ahead });
  latest.current = { key, stored, groups, ahead: latest.current.key === key ? latest.current.ahead : null };

  const reload = useCallback(() => {
    if (source) return void source.load(true);
    setLoadError("");
    client.models().then(
      (g) => latest.current.key === key && setGroups(g),
      (e) => latest.current.key === key && setLoadError(explain(e)),
    );
  }, [client, key, source]);

  useEffect(() => {
    if (source) {
      if (live) void source.load(false);
      return;
    }
    setGroups(offered ? client.heldModels() : undefined);
    setAhead(null);
    setLoadError("");
    if (offered && live) reload();
  }, [client, offered, live, reload, source]);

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
          if (source) await source.set(ask);
          else if (latest.current.key === key) await client.setModel(ask);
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
    [client, key, reload, toast, source],
  );

  if (!offered || !stored) return null;
  return { now: ahead ?? stored, groups, loadError, error, clearError, saving: !!ahead, reload, change };
}
