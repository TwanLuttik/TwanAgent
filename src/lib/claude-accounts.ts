/** One Claude login the user added. The token stays on disk; only the tail is shown. */
export type ClaudeAccount = {
  id: string;
  label: string;
  tail: string;
  kind: string;
  active: boolean;
};

/** `active` is `default` or a named account id. */
export type ClaudeAccountList = {
  active: string;
  saved_key: boolean;
  accounts: ClaudeAccount[];
};

export const DEFAULT_CLAUDE_ACCOUNT = "default";

/** `console` is billed per token through the API. `subscription` is Claude Code's own login, and chats run through Claude Code. */
export type ClaudeCliLogin = "none" | "console" | "subscription";

export const CLAUDE_KEYS_URL = "https://platform.claude.com/settings/keys";
export const CLAUDE_CODE_URL = "https://code.claude.com/docs/en/setup";
export const CLAUDE_LOGIN = "claude auth login";

/** Claude Code 2.1.41 added `claude auth login`. Older versions sign in when `claude` starts. */
export function claudeLoginCommand(version: string | null | undefined): string {
  const parts = (version ?? "").split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return CLAUDE_LOGIN;
  const least = [2, 1, 41];
  const differs = least.findIndex((min, index) => parts[index] !== min);
  return differs === -1 || parts[differs] > least[differs] ? CLAUDE_LOGIN : "claude";
}

/** The named account in use, or null when Default is selected. */
export function activeAccountLabel(list: ClaudeAccountList | null | undefined): string | null {
  if (!list || list.active === DEFAULT_CLAUDE_ACCOUNT) return null;
  const row = list.accounts.find((account) => account.id === list.active);
  const label = row?.label.trim();
  return label ? label : null;
}

export function accountKindLabel(kind: string): string {
  return kind === "oauth" ? "OAuth token" : "API key";
}

/** The tail is already only the last four characters. */
export function accountTail(tail: string): string {
  const end = tail.trim();
  return end ? `••••${end}` : "Token saved";
}

/** The signed-in connection is the default account. A saved key is the fallback name. */
export function defaultAccountLabel(email: string | null | undefined, savedKey = false): string {
  const trimmed = email?.trim() ?? "";
  if (trimmed) return trimmed;
  if (savedKey) return "Saved key";
  return "Default";
}

export function defaultAccountNote(savedKey: boolean, email?: string | null): string {
  if (email?.trim()) return "CLI login";
  return savedKey ? "Saved key" : "Environment or CLI, when one is signed in";
}
