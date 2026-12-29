import type { ProviderId } from "./provider";

const listeners = new Set<() => void>();

const PROVIDER_ORDER: ProviderId[] = ["xai", "anthropic", "minimax", "openai", "deepseek"];

/** Login chosen on the new-chat composer, before a conversation exists. */
let pending = "";

function notify() {
  for (const listener of listeners) listener();
}

/** Empty is the default key. A named id is copied onto the chat when it is created. */
export function pendingChatAccount(): string {
  return pending;
}

export function setPendingChatAccount(id: string): void {
  const next = id.trim() === "default" ? "" : id.trim();
  if (next === pending) return;
  pending = next;
  notify();
}

export function subscribePendingChatAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Empty and `default` both mean the saved key, not a named login. */
export function chatProviderAccount(value: string | null | undefined): string {
  const id = (value ?? "").trim();
  return !id || id === "default" ? "" : id;
}

function namedId(value: string): string {
  const id = value.trim();
  return !id || id === "default" ? "" : id;
}

/** One id per provider. A bare id is a Claude login from before the other providers had accounts. */
export function readAccountMap(value: string | null | undefined): Partial<Record<ProviderId, string>> {
  const raw = chatProviderAccount(value);
  if (!raw) return {};
  if (!raw.startsWith("{")) return { anthropic: raw };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map: Partial<Record<ProviderId, string>> = {};
    for (const provider of PROVIDER_ORDER) {
      const id = parsed[provider];
      if (typeof id !== "string") continue;
      const next = namedId(id);
      if (next) map[provider] = next;
    }
    return map;
  } catch {
    return {};
  }
}

/** The login this chat uses for one provider. Empty is Default. */
export function accountForProvider(value: string | null | undefined, provider: ProviderId): string {
  return readAccountMap(value)[provider] ?? "";
}

/** Store one provider's login and leave the others alone. Empty and `default` clear that provider. */
export function writeAccountForProvider(
  value: string | null | undefined,
  provider: ProviderId,
  id: string,
): string {
  const map = readAccountMap(value);
  const next = namedId(id);
  if (next) map[provider] = next;
  else delete map[provider];
  const chosen = PROVIDER_ORDER.filter((key) => map[key]);
  if (chosen.length === 0) return "";
  if (chosen.length === 1 && chosen[0] === "anthropic") return map.anthropic ?? "";
  const stored: Partial<Record<ProviderId, string>> = {};
  for (const key of chosen) stored[key] = map[key];
  return JSON.stringify(stored);
}
