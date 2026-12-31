import type { ProviderId } from "./provider.ts";

/** The provider Settings should open on. Set just before Settings opens. */
let requested: ProviderId | null = null;
const listeners = new Set<() => void>();

export function requestProviderSetup(provider: ProviderId): void {
  requested = provider;
  for (const listener of listeners) listener();
}

/** Returns the requested provider once. */
export function takeProviderSetup(): ProviderId | null {
  const provider = requested;
  requested = null;
  return provider;
}

export function subscribeProviderSetup(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
