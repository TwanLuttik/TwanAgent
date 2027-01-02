import { useEffect, useMemo, useState } from "react";
import { accountFromUsage, forecastAccounts, forecastHeadline } from "../lib/account-forecast";
import { useAccountUsage, useClaudeAccountUsages } from "../lib/account-usage-store";
import * as api from "../lib/tauri";
import { rangeStartMs, type UsageEvent } from "../lib/usage";
import { createUsageSync } from "../lib/usage-sync";

type UsageLog = { phase: "loading" | "ready"; events: UsageEvent[]; error: string };

const NO_EVENTS: UsageEvent[] = [];
/** The rows from the last open, so reopening paints at once while fresh rows load. */
let lastEvents: UsageEvent[] | null = null;
let lastCloud: api.ApiCloudUsageProject[] = [];
const usageSync = createUsageSync(() => api.usageSync());

/** Ninety days of recorded turns. Ranges filter these same rows. */
export function useUsageLog() {
  const [log, setLog] = useState<UsageLog>(() =>
    lastEvents
      ? { phase: "ready", events: lastEvents, error: "" }
      : { phase: "loading", events: NO_EVENTS, error: "" },
  );
  const [cloud, setCloud] = useState(lastCloud);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let gone = false;
    const since = new Date(rangeStartMs(90)).toISOString();
    let latest = 0;
    let failed = false;
    const load = () => {
      const request = ++latest;
      return api
        .usageList(since)
        .then((rows) => {
          if (gone || request !== latest) return;
          lastEvents = rows;
          setLog({ phase: "ready", events: rows, error: "" });
        })
        .catch((e) => {
          if (gone || request !== latest) return;
          failed = true;
          setLog((prev) => ({ phase: "ready", events: prev.events, error: String(e) }));
        });
    };
    const mark = usageSync.mark();
    void load();
    // The server log lands in the same table, so the list is read again when it brought rows.
    void usageSync.changedSince(mark).then((changed) => {
      if ((changed || failed) && !gone) void load();
    });
    void api
      .usageCloud()
      .then((rows) => {
        if (gone) return;
        lastCloud = rows;
        setCloud(rows);
      })
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [attempt]);

  const retry = () => {
    setLog((prev) => ({ ...prev, phase: prev.events.length ? "ready" : "loading", error: "" }));
    setAttempt((n) => n + 1);
  };
  return { ...log, cloud, retry };
}

/** Plan limits of every signed-in account and where the current pace leads. */
export function useAccountForecasts(events: UsageEvent[] = NO_EVENTS) {
  const grok = useAccountUsage("xai");
  const claude = useAccountUsage("anthropic");
  const claudeLogins = useClaudeAccountUsages();
  const minimax = useAccountUsage("minimax");
  const openai = useAccountUsage("openai");
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const noClaude = claudeLogins.usages.length === 0 && !claude.usage;
  const rows = useMemo(() => {
    const sources = claudeLogins.usages.length > 0 ? claudeLogins.usages : [claude.usage];
    return [
      accountFromUsage("xai", grok.usage, nowMs),
      ...sources.map((usage) => accountFromUsage("anthropic", usage, nowMs)),
      accountFromUsage("minimax", minimax.usage, nowMs),
      accountFromUsage("openai", openai.usage, nowMs),
    ].flatMap((account) => forecastAccounts(account, events, nowMs));
  }, [claude.usage, claudeLogins.usages, events, grok.usage, minimax.usage, nowMs, openai.usage]);
  const headline = useMemo(() => forecastHeadline(rows, nowMs), [nowMs, rows]);
  const waiting =
    (grok.loading && !grok.usage) ||
    (noClaude && (claude.loading || claudeLogins.loading)) ||
    (minimax.loading && !minimax.usage) ||
    (openai.loading && !openai.usage);
  return { rows, headline, nowMs, checking: waiting && rows.every((row) => row.account.reconnect) };
}

export type AccountForecasts = ReturnType<typeof useAccountForecasts>;
