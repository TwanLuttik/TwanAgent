import { useCallback, useEffect, useState } from "react";
import type { AccountUsage } from "../lib/account-usage";
import { refreshAccountUsage, useAccountUsage, useClaudeAccountUsages } from "../lib/account-usage-store";
import type { ClaudeAccountList } from "../lib/claude-accounts";
import type { ProviderId } from "../lib/provider";
import type { ProviderAccount } from "../lib/provider-accounts";
import * as api from "../lib/tauri";

type Named = Partial<Record<ProviderId, ProviderAccount[]>>;
const NAMED: ProviderId[] = ["xai", "minimax", "openai", "deepseek"];

/** The last lists, so reopening Settings does not flash. */
let lastClaude: ClaudeAccountList | null = null;
let lastNamed: Named = {};

/** Named logins and allowances for every provider on the Providers page. */
export function useProviderAccounts() {
  const [claude, setClaude] = useState(lastClaude);
  const [named, setNamed] = useState(lastNamed);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const xai = useAccountUsage("xai");
  const anthropic = useAccountUsage("anthropic");
  const minimax = useAccountUsage("minimax");
  const openai = useAccountUsage("openai");
  const claudeUsage = useClaudeAccountUsages();

  const reload = useCallback((provider?: ProviderId) => {
    if (!provider || provider === "anthropic") {
      void api
        .claudeAccounts()
        .then((next) => {
          lastClaude = next;
          setClaude(next);
        })
        .catch(() => undefined);
    }
    for (const id of NAMED) {
      if (provider && provider !== id) continue;
      void api
        .providerAccounts(id)
        .then((next) => {
          lastNamed = { ...lastNamed, [id]: next.accounts };
          setNamed(lastNamed);
        })
        .catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    reload();
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  const changed = useCallback(
    (provider: ProviderId) => {
      reload(provider);
      refreshAccountUsage(Date.now());
    },
    [reload],
  );

  const usage: Partial<Record<ProviderId, AccountUsage | null>> = {
    xai: xai.usage,
    anthropic: anthropic.usage,
    minimax: minimax.usage,
    openai: openai.usage,
  };
  const loading: Partial<Record<ProviderId, boolean>> = {
    xai: xai.loading,
    anthropic: anthropic.loading || claudeUsage.loading,
    minimax: minimax.loading,
    openai: openai.loading,
  };
  return { claude, named, usage, loading, claudeUsage: claudeUsage.usages, nowMs, changed };
}
