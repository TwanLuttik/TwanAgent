// Keychain items that stay readable while the phone is locked, moved over from
// items that were readable only while unlocked. No React Native imports.
import type { Credentials, CredentialStore } from "../client/types.ts";

/** One accessibility class of the keychain. Reads reject when the item can't be read now. */
export interface Keychain {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export class VaultLocked extends Error {
  constructor() {
    super("The keychain can't be read right now.");
  }
}

export const movedKey = (key: string) => `${key}.v2`;

/**
 * Items live under a new key in `now`. An item still under its old key in `old`
 * is copied, read back, and only then removed, so one copy always exists.
 * `unlocked` says whether `old` is readable at this moment.
 */
export function migratingVault(now: Keychain, old: Keychain, unlocked: () => Promise<boolean> = async () => true): Keychain {
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };
  const clean = new Set<string>();
  const dropOld = (key: string) => (clean.has(key) ? Promise.resolve() : old.remove(key).then(() => void clean.add(key), () => {}));

  return {
    get: (key) =>
      serial(async () => {
        const held = await now.get(movedKey(key));
        if (held !== null) {
          await dropOld(key);
          return held;
        }
        const before = await old.get(key);
        if (before === null) {
          // Absence only counts when the old items could have been seen.
          if (!(await unlocked())) throw new VaultLocked();
          return null;
        }
        try {
          await now.set(movedKey(key), before);
          if ((await now.get(movedKey(key))) === before) await dropOld(key);
          else await now.remove(movedKey(key)).catch(() => {});
        } catch {
          // Tried again on the next read. The old copy is untouched.
        }
        return before;
      }),
    set: (key, value) =>
      serial(async () => {
        await now.set(movedKey(key), value);
        await dropOld(key);
      }),
    remove: (key) =>
      serial(async () => {
        // Old first, so a half-finished removal can't bring an older value back.
        await old.remove(key);
        await now.remove(movedKey(key));
      }),
  };
}

export function credentialStore(vault: Keychain, key = "twanagent.credentials"): CredentialStore {
  return {
    /** Rejects when the keychain can't be read. Null means there is no pairing. */
    async load() {
      const raw = await vault.get(key);
      if (!raw) return null;
      try {
        const c = JSON.parse(raw) as Credentials;
        return c.identity && c.seed && c.grant ? c : null;
      } catch {
        return null;
      }
    },
    save: (c) => vault.set(key, JSON.stringify(c)),
    clear: () => vault.remove(key),
  };
}
