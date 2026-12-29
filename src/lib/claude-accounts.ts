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
