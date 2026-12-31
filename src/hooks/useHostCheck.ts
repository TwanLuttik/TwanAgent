import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../lib/tauri";
import type { HostCheck, HostPrompt, ServerLogin } from "../lib/tauri";

export type HostCheckState =
  | { kind: "checking"; last: HostCheck | null }
  | { kind: "done"; check: HostCheck }
  | { kind: "failed"; error: string; last: HostCheck | null };

/** Verifies an untrusted host key and reads the installed version while the trust step is open. */
export function useHostCheck(login: ServerLogin, prompt: HostPrompt, serverId: string | null) {
  const [state, setState] = useState<HostCheckState>({ kind: "checking", last: null });
  const attempt = useRef(0);

  const run = useCallback(
    (ask: boolean) => {
      const mine = ++attempt.current;
      setState((now) => ({ kind: "checking", last: now.kind === "done" ? now.check : now.last }));
      api.checkAgentHost(login, prompt, serverId, ask).then(
        (check) => {
          if (mine === attempt.current) setState({ kind: "done", check });
        },
        (err) => {
          if (mine !== attempt.current) return;
          const text = err instanceof Error ? err.message : String(err);
          setState((now) => ({
            kind: "failed",
            error: text.charAt(0).toUpperCase() + text.slice(1),
            last: now.kind === "done" ? now.check : now.last,
          }));
        },
      );
    },
    [login, prompt, serverId],
  );

  useEffect(() => {
    run(false);
    return () => {
      attempt.current += 1;
    };
  }, [run]);

  return { state, check: state.kind === "done" ? state.check : state.last, run };
}
