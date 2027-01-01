import { useCallback, useEffect, useRef, useState } from "react";
import { analyticsBuckets, type CaptainAnalytics } from "../lib/captain-analytics";
import * as api from "../lib/tauri";
import type { UsageRange } from "../lib/usage";

export type CaptainAnalyticsState =
  | { phase: "loading" }
  | { phase: "ready"; report: CaptainAnalytics; range: UsageRange; stale: boolean; error: string }
  | { phase: "error"; error: string };

/** The last reports seen, so reopening the page paints at once. */
const seen = new Map<string, CaptainAnalytics>();

const keyOf = (range: UsageRange, captain: string, split: boolean) => `${range}|${captain}|${split}`;

function initial(range: UsageRange, captain: string, split: boolean): CaptainAnalyticsState {
  const report = seen.get(keyOf(range, captain, split));
  return report ? { phase: "ready", report, range, stale: false, error: "" } : { phase: "loading" };
}

/** One aggregated report from Rust. The previous one stays up, dimmed, while another loads. */
export function useCaptainAnalytics(range: UsageRange, captain: string, split: boolean) {
  const [state, setState] = useState<CaptainAnalyticsState>(() => initial(range, captain, split));
  const [attempt, setAttempt] = useState(0);
  const force = useRef(false);

  useEffect(() => {
    let gone = false;
    const key = keyOf(range, captain, split);
    const refresh = force.current;
    force.current = false;
    const known = seen.get(key);
    setState((prev) =>
      known
        ? { phase: "ready", report: known, range, stale: refresh, error: "" }
        : prev.phase === "ready"
          ? { ...prev, stale: true, error: "" }
          : { phase: "loading" },
    );
    api
      .captainAnalytics({ buckets: analyticsBuckets(range), captain, split, refresh })
      .then((report) => {
        if (!report) throw new Error("No report came back.");
        if (refresh) seen.clear();
        seen.set(key, report);
        if (!gone) setState({ phase: "ready", report, range, stale: false, error: "" });
      })
      .catch((e) => {
        if (gone) return;
        const error = e instanceof Error ? e.message : String(e);
        setState(known ? { phase: "ready", report: known, range, stale: false, error } : { phase: "error", error });
      });
    return () => {
      gone = true;
    };
  }, [range, captain, split, attempt]);

  const reload = useCallback(() => {
    force.current = true;
    setAttempt((n) => n + 1);
  }, []);
  return { state, reload };
}
