import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ClaudeAccountList, ClaudeCliLogin } from "../claude-accounts.ts";
import { setCustomModels, type CustomModel } from "../model-providers/custom.ts";
import type { ProviderAccountList } from "../provider-accounts.ts";

export type KeyStatus = { saved: boolean; env: boolean };
export type Effort = { id: string; label: string; detail?: string };
export type ModelProvider = "xai" | "anthropic" | "minimax" | string;

export type Model = {
  id: string;
  name: string;
  efforts: Effort[];
  context_window?: number | null;
  context_windows?: number[] | null;
  provider?: ModelProvider;
  /** Claude capability ids: vision, thinking, pdf, effort. */
  capabilities?: string[] | null;
};
export type ProviderStatus = {
  id: string;
  ready: boolean;
  hint: string;
};

export type Runtime = {
  installed: boolean;
  logged_in: boolean;
  version: string | null;
  email: string | null;
  default_model: string;
  default_effort: string;
  models: Model[];
  has_key: boolean;
  ready: boolean;
  hint: string;
  providers?: ProviderStatus[];
};

/**
 * The runtime with the model list.
 * `force` drops the cached provider lists and asks every provider again.
 * That is what a new API key needs: the old key may not have seen every model.
 */
export function runtime(force = false): Promise<Runtime> {
  return invoke("runtime", { force });
}

/** The runtime painted last launch. Null until one probe has finished. */
export function runtimeCached(): Promise<Runtime | null> {
  return invoke("runtime_cached");
}

export type GrokCliInfo = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  email: string | null;
  /** A newer release than `version`. Empty when this install is current. */
  update?: string;
};

export function cliInfo(): Promise<GrokCliInfo> {
  return invoke("cli_info");
}

export type ClaudeCliInfo = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  /** Whether chats can run on this login. */
  login?: ClaudeCliLogin;
  email: string | null;
  /** A newer release than `version`. Empty when this install is current. */
  update?: string;
};

export function claudeCliInfo(): Promise<ClaudeCliInfo> {
  return invoke("claude_cli_info");
}

export type MinimaxCliInfo = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  email: string | null;
  /** A newer release than `version`. Empty when this install is current. */
  update?: string;
};

export function minimaxCliInfo(): Promise<MinimaxCliInfo> {
  return invoke("minimax_cli_info");
}

/** Install the newer CLI with that CLI's own updater, then return the version now on disk. */
export function cliUpdate(provider: "xai" | "anthropic" | "minimax"): Promise<GrokCliInfo> {
  return invoke("cli_update", { provider });
}

export type ApiAccountUsageWindow = {
  id: string;
  label: string;
  used_percent: number;
  resets_at?: string | null;
};

export type ApiAccountUsage = {
  provider: string;
  connected: boolean;
  label: string;
  windows: ApiAccountUsageWindow[];
};

/** Allowance on the signed-in Claude account. Disconnected when Claude is not logged in. */
export function accountUsage(): Promise<ApiAccountUsage> {
  return invoke("account_usage");
}

/** The last Claude allowance saved in the app database. Null until one has loaded. */
export function accountUsageCached(): Promise<ApiAccountUsage | null> {
  return invoke("account_usage_cached");
}

/** The CLI login plus every saved Claude Pro account. Each row is one login. */
export function claudeAccountsUsage(): Promise<unknown[]> {
  return invoke("claude_accounts_usage");
}

/** Stored Claude allowances. This does not call Anthropic. */
export function claudeAccountsUsageCached(): Promise<unknown[]> {
  return invoke("claude_accounts_usage_cached");
}

/** A chat through Claude Code reported new limits. They are in the stored allowances. */
export function onClaudeLimits(fn: () => void): Promise<UnlistenFn> {
  return listen("claude-limits-changed", () => fn());
}

/** Token-plan quota, or a pay-as-you-go balance, for the signed-in MiniMax account. */
export function minimaxAccountUsage(): Promise<ApiAccountUsage> {
  return invoke("minimax_account_usage");
}

/** The last MiniMax allowance saved in the app database. Null until one has loaded. */
export function minimaxAccountUsageCached(): Promise<ApiAccountUsage | null> {
  return invoke("minimax_account_usage_cached");
}

/** Weekly pool, or a prepaid balance, for the signed-in Grok account. An API key has neither. */
export function xaiAccountUsage(): Promise<ApiAccountUsage> {
  return invoke("xai_account_usage");
}

/** The last Grok allowance saved in the app database. Null until one has loaded. */
export function xaiAccountUsageCached(): Promise<ApiAccountUsage | null> {
  return invoke("xai_account_usage_cached");
}

/** Prepaid credits, monthly cap, and the token window from the last GPT reply. */
export function openaiAccountUsage(): Promise<ApiAccountUsage> {
  return invoke("openai_account_usage");
}

/** The last GPT allowance saved in the app database. Null until one has loaded. */
export function openaiAccountUsageCached(): Promise<ApiAccountUsage | null> {
  return invoke("openai_account_usage_cached");
}

export type ApiAccountUsageSample = {
  provider: string;
  window_id: string;
  resets_at: string;
  used_percent: number;
  recorded_at: string;
};

/** Allowance readings saved each time an account refreshes. Oldest first. */
export function accountUsageHistory(): Promise<ApiAccountUsageSample[]> {
  return invoke("account_usage_history");
}

export type UsageDbInfo = {
  path: string;
  bytes: number;
  exists: boolean;
};

export function usageDbInfo(): Promise<UsageDbInfo> {
  return invoke("usage_db_info");
}

export function usageDbReset(): Promise<UsageDbInfo> {
  return invoke("usage_db_reset");
}

export function usageDbOpen(): Promise<void> {
  return invoke("usage_db_open");
}

export function openedWorkspaces(): Promise<string[]> {
  return invoke("opened_workspaces");
}

export function forgetWorkspace(path: string): Promise<boolean> {
  return invoke("forget_workspace", { path });
}

export function keyStatus(): Promise<KeyStatus> {
  return invoke("key_status");
}

export function setKey(key: string): Promise<KeyStatus> {
  return invoke("set_key", { key });
}

export function clearKey(): Promise<KeyStatus> {
  return invoke("clear_key");
}

export function anthropicKeyStatus(): Promise<KeyStatus> {
  return invoke("anthropic_key_status");
}

export function setAnthropicKey(key: string): Promise<KeyStatus> {
  return invoke("set_anthropic_key", { key });
}

export function clearAnthropicKey(): Promise<KeyStatus> {
  return invoke("clear_anthropic_key");
}

export function claudeAccounts(): Promise<ClaudeAccountList> {
  return invoke("claude_accounts");
}

export function claudeAccountSave(input: {
  id?: string;
  label: string;
  token: string;
  useNow?: boolean;
}): Promise<ClaudeAccountList> {
  return invoke("claude_account_save", {
    id: input.id ?? null,
    label: input.label,
    token: input.token,
    use_now: input.useNow ?? false,
  });
}

export function claudeAccountUse(id: string): Promise<ClaudeAccountList> {
  return invoke("claude_account_use", { id });
}

export function claudeAccountRemove(id: string): Promise<ClaudeAccountList> {
  return invoke("claude_account_remove", { id });
}

export function providerAccounts(provider: string): Promise<ProviderAccountList> {
  return invoke("provider_accounts", { provider });
}

export function providerAccountSave(input: {
  provider: string;
  id?: string;
  label: string;
  token: string;
}): Promise<ProviderAccountList> {
  return invoke("provider_account_save", {
    provider: input.provider,
    id: input.id ?? null,
    label: input.label,
    token: input.token,
  });
}

export function providerAccountRemove(provider: string, id: string): Promise<ProviderAccountList> {
  return invoke("provider_account_remove", { provider, id });
}

async function rememberCustomModels(call: Promise<CustomModel[]>): Promise<CustomModel[]> {
  const rows = await call;
  setCustomModels(rows);
  return rows;
}

export function customModels(): Promise<CustomModel[]> {
  return rememberCustomModels(invoke("custom_models"));
}

export function customModelAdd(input: {
  provider: string;
  id: string;
  name: string;
  contextWindow: number | null;
}): Promise<CustomModel[]> {
  return rememberCustomModels(
    invoke("custom_model_add", {
      provider: input.provider,
      id: input.id,
      name: input.name,
      context_window: input.contextWindow,
    }),
  );
}

/** Change the display name. An empty name shows the id again. */
export function customModelRename(id: string, name: string): Promise<CustomModel[]> {
  return rememberCustomModels(invoke("custom_model_rename", { id, name }));
}

export function customModelRemove(id: string): Promise<CustomModel[]> {
  return rememberCustomModels(invoke("custom_model_remove", { id }));
}

export function minimaxKeyStatus(): Promise<KeyStatus> {
  return invoke("minimax_key_status");
}

export function setMinimaxKey(key: string): Promise<KeyStatus> {
  return invoke("set_minimax_key", { key });
}

export function clearMinimaxKey(): Promise<KeyStatus> {
  return invoke("clear_minimax_key");
}

export function openAiKeyStatus(): Promise<KeyStatus> {
  return invoke("openai_key_status");
}

export function setOpenAiKey(key: string): Promise<KeyStatus> {
  return invoke("set_openai_key", { key });
}

export function clearOpenAiKey(): Promise<KeyStatus> {
  return invoke("clear_openai_key");
}

export function deepSeekKeyStatus(): Promise<KeyStatus> {
  return invoke("deepseek_key_status");
}

export function setDeepSeekKey(key: string): Promise<KeyStatus> {
  return invoke("set_deepseek_key", { key });
}

export function clearDeepSeekKey(): Promise<KeyStatus> {
  return invoke("clear_deepseek_key");
}
