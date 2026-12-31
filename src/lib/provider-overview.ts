import { formatResetWhen, parseResetMs, usedPercentOf } from "./account-forecast.ts";
import { formatAccountBalance, formatAccountReset, formatAccountUsed, type AccountUsage } from "./account-usage.ts";
import { accountKindLabel, accountTail, DEFAULT_CLAUDE_ACCOUNT, type ClaudeAccountList, type ClaudeCliLogin } from "./claude-accounts.ts";
import type { ProviderAccount } from "./provider-accounts.ts";
import type { ProviderId } from "./provider.ts";

/** What the Providers page in Settings says about each provider and its logins. */

export type DetectedCli = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  /** Claude only. */
  login?: ClaudeCliLogin;
  email: string | null;
  update?: string;
};

export type ProviderKey = { saved: boolean; env: boolean };

export type OverviewAccount = {
  id: string;
  kind: "cli" | "key" | "env" | "named";
  label: string;
  /** How this account signs in. Empty when the label already says so. */
  detail: string;
  /** New chats use this account. */
  active: boolean;
  usage: AccountUsage | null;
};

export type ProviderOverview = {
  state: "checking" | "connected" | "offline";
  accounts: OverviewAccount[];
};

/** Whether chats can run on this CLI login. */
export function cliSignedIn(cli: DetectedCli | null | undefined): boolean {
  if (!cli?.logged_in) return false;
  // `ant auth login` leaves a Console login without installing `claude`.
  return cli.installed || cli.login === "console";
}

/** How a CLI login signs in. */
export function cliLoginName(cli: DetectedCli, fallback = "CLI login"): string {
  if (cli.login === "subscription") return "Claude Code login";
  return cli.login === "console" ? "Console login" : fallback;
}

/** The newer CLI version on offer, or empty. */
export function cliUpdate(cli: DetectedCli | null): string {
  return cli?.installed && cli.update && cli.update !== cli.version ? cli.update : "";
}

function hasReading(usage: AccountUsage | null | undefined): usage is AccountUsage {
  return Boolean(usage?.connected && (usage.windows.length > 0 || usage.balanceCents != null || usage.creditStatus));
}

function fetchedMs(usage: AccountUsage): number {
  const at = usage.fetchedAt ? Date.parse(usage.fetchedAt) : NaN;
  return Number.isFinite(at) ? at : 0;
}

/**
 * The allowance of one Claude login. The provider-wide snapshot is read more often than the
 * per-login one, but it only describes the CLI while no named account is in use.
 */
export function claudeUsageFor(
  accountId: string,
  logins: readonly AccountUsage[],
  shared: AccountUsage | null,
  activeId: string,
): AccountUsage | null {
  const own = logins.find((row) => row.accountId === accountId) ?? null;
  if (accountId !== DEFAULT_CLAUDE_ACCOUNT || activeId !== DEFAULT_CLAUDE_ACCOUNT) return own;
  if (!hasReading(shared)) return own ?? shared;
  if (!hasReading(own)) return shared;
  if (own.windows.length > 0 !== shared.windows.length > 0) return own.windows.length > 0 ? own : shared;
  return fetchedMs(shared) > fetchedMs(own) ? shared : own;
}

export function providerOverview({
  provider,
  hasCli,
  cli,
  key,
  envName,
  claude = null,
  named = [],
  usage = null,
  claudeUsage = [],
}: {
  provider: ProviderId;
  hasCli: boolean;
  cli: DetectedCli | null;
  key: ProviderKey | null;
  envName: string;
  claude?: ClaudeAccountList | null;
  named?: readonly ProviderAccount[];
  usage?: AccountUsage | null;
  claudeUsage?: readonly AccountUsage[];
}): ProviderOverview {
  const isClaude = provider === "anthropic";
  const activeId = (isClaude && claude?.active) || DEFAULT_CLAUDE_ACCOUNT;
  const onDefault = activeId === DEFAULT_CLAUDE_ACCOUNT;
  const cliReady = cliSignedIn(cli);
  const hasKey = Boolean(key?.saved || key?.env);
  // Grok and Claude read their allowance from the CLI login. The others read it from the login in use.
  const usageFromCli = provider === "xai" || isClaude;
  const defaultUsage = isClaude ? claudeUsageFor(DEFAULT_CLAUDE_ACCOUNT, claudeUsage, usage, activeId) : usage;

  const accounts: OverviewAccount[] = [];
  // Every provider sends a saved key first, then the environment, then the CLI.
  if (hasKey) {
    accounts.push({
      id: key?.saved ? "key" : "env",
      kind: key?.saved ? "key" : "env",
      label: key?.saved ? "Saved API key" : "Environment key",
      detail: key?.saved ? "" : envName,
      active: onDefault,
      usage: usageFromCli && cliReady ? null : defaultUsage,
    });
  }
  if (cli && cliReady) {
    const email = cli.email?.trim();
    const how = cliLoginName(cli);
    accounts.push({
      id: isClaude ? DEFAULT_CLAUDE_ACCOUNT : "cli",
      kind: "cli",
      label: email || how,
      detail: email ? how : "",
      active: onDefault && !hasKey,
      usage: usageFromCli || !hasKey ? defaultUsage : null,
    });
  }
  for (const row of isClaude ? (claude?.accounts ?? []) : named) {
    const label = row.label.trim();
    if (!label) continue;
    accounts.push({
      id: row.id,
      kind: "named",
      label,
      detail: `${accountKindLabel(row.kind)} · ${accountTail(row.tail)}`,
      active: isClaude && row.id === activeId,
      usage: isClaude ? claudeUsageFor(row.id, claudeUsage, usage, activeId) : null,
    });
  }

  if (accounts.some((row) => row.active)) return { state: "connected", accounts };
  // A provider without a CLI has nothing else to wait for.
  if ((hasCli && !cli) || (!hasCli && !key)) return { state: "checking", accounts };
  return { state: "offline", accounts };
}

/** One line for a provider that has no working login. `extra` counts named accounts. */
export function offlineHint(provider: ProviderId, title: string, cli: DetectedCli | null, loginCommand: string, extra: number): string {
  if (extra > 0) return provider === "anthropic" ? "Choose an account to use for Claude chats." : `Add a default API key to turn on ${title} models.`;
  if (loginCommand && cli?.installed) return `Run ${loginCommand} or add an API key.`;
  if (provider === "anthropic") return "Sign in to Claude Code or add an API key.";
  return `Add an API key to use ${title} models.`;
}

export type UsageBar = {
  id: string;
  label: string;
  /** 0–100 spent, whichever way the provider counts. */
  used: number;
  text: string;
  reset: string;
  /** The exact reset time, for a tooltip. */
  resetTitle: string;
  tone: "normal" | "warn" | "err";
};

export type UsageView =
  | { kind: "bars"; bars: UsageBar[] }
  | { kind: "credit"; value: string; label: string; tone: "normal" | "err" };

/** "5h" reads as "5-hour limit" where there is room. */
export function usageWindowName(id: string, label: string): string {
  const text = label.trim();
  const lower = text.toLowerCase();
  const hours = lower.match(/^(\d+(?:\.\d+)?)h$/);
  if (hours) return `${hours[1]}-hour limit`;
  if (lower === "7d" || lower === "week") return "Weekly limit";
  if (lower === "day") return "Daily limit";
  if (lower === "month") return "Monthly limit";
  if (id === "extra") return "Extra usage";
  if (id.startsWith("seven_day_") || id.startsWith("weekly_scoped")) return `${text} weekly limit`;
  return text;
}

/** Every limit on a login, or its credit balance. Null when there is nothing to show. */
export function usageView(provider: ProviderId, usage: AccountUsage | null | undefined, nowMs = Date.now()): UsageView | null {
  if (!hasReading(usage)) return null;
  if (usage.windows.length > 0) {
    return {
      kind: "bars",
      bars: usage.windows.map((row) => {
        // MiniMax reports percent left.
        const used = usedPercentOf(row.usedPercent, provider === "minimax");
        const at = parseResetMs(row.resetsAt);
        const left = at == null ? "" : formatAccountReset(row.resetsAt, nowMs);
        return {
          id: row.id,
          label: usageWindowName(row.id, row.label),
          used,
          text: `${formatAccountUsed(used)} used`,
          reset: at == null ? "No reset scheduled" : left === "reset" ? "Reset since last check" : `Resets in ${left}`,
          resetTitle: at == null || left === "reset" ? "" : formatResetWhen(at, nowMs),
          tone: used >= 95 ? "err" : used >= 80 ? "warn" : "normal",
        };
      }),
    };
  }
  const amount = formatAccountBalance(usage.balanceCents, usage.balanceCurrency ?? "USD");
  if (amount) return { kind: "credit", value: amount, label: "credits left", tone: "normal" };
  if (usage.creditStatus === "exhausted") return { kind: "credit", value: "Used up", label: "credits", tone: "err" };
  if (usage.creditStatus === "available") return { kind: "credit", value: "Available", label: "credits", tone: "normal" };
  return { kind: "credit", value: "No limit", label: "API billing", tone: "normal" };
}
