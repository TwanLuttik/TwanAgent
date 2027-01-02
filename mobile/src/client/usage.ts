// Usage kept on the phone, so opening it again doesn't ask the desktop every time.
import { hex, utf8 } from "../protocol/bytes.ts";
import { RpcError } from "../protocol/connection.ts";
import { sha } from "../protocol/crypto.ts";
import { num, obj } from "../protocol/normalize.ts";
import type { UsageAccounts, UsageHistory } from "../protocol/types.ts";
import { usageAccounts, usageHistory } from "../protocol/usage.ts";

/** Whether the desktop serves usage. `unknown` until it has answered once. */
export type UsageSupport = "unknown" | "supported" | "unsupported";
export type UsageKind = "accounts" | "history";

/** How long an answer counts as fresh. */
export const USAGE_FRESH: Record<UsageKind, number> = { accounts: 5 * 60000, history: 15 * 60000 };
/** Automatic retries after a failure wait this long. */
const RETRY_AFTER = 30000;
export const USAGE_CACHE_VERSION = 1;
const MAX_CHARS = 4_000_000;

/** Small text files. Failures may throw; the cache then lives in memory. */
export interface UsageDisk {
  read(name: string): string | null;
  write(name: string, text: string): void;
  /** Removes every file. */
  clear(): void;
}

export function memoryDisk(): UsageDisk & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return { files, read: (n) => files.get(n) ?? null, write: (n, t) => void files.set(n, t), clear: () => files.clear() };
}

export type UsageSlot<T> = {
  data: T | null;
  /** When this phone received `data`. */
  savedAt: number;
  loading: boolean;
  error: string;
};
export type UsageState = { accounts: UsageSlot<UsageAccounts>; history: UsageSlot<UsageHistory> };

type Data = { accounts: UsageAccounts; history: UsageHistory };
const READ: { [K in UsageKind]: (v: unknown) => Data[K] | null } = { accounts: usageAccounts, history: usageHistory };
const KINDS: UsageKind[] = ["accounts", "history"];
const empty = <T>(): UsageSlot<T> => ({ data: null, savedAt: 0, loading: false, error: "" });

/** Minutes east of UTC. */
export const utcOffset = (at = Date.now()) => Math.max(-840, Math.min(840, Math.round(-new Date(at).getTimezoneOffset()))) || 0;

export type UsageCacheOptions = {
  identity: string;
  deviceId: string;
  disk?: UsageDisk;
  fetch: { [K in UsageKind]: (refresh: boolean, offset: number) => Promise<Data[K]> };
  /** Whether the desktop is connected and serves usage. */
  reachable: () => boolean;
  now?: () => number;
  offset?: () => number;
};

type Flight = { done: Promise<void>; forced: boolean };

export class UsageCache {
  private o: UsageCacheOptions;
  private disk: UsageDisk;
  private scope: string;
  private state: UsageState = { accounts: empty(), history: empty() };
  private listeners = new Set<() => void>();
  private flights = new Map<UsageKind, Flight>();
  private failedAt: Record<UsageKind, number> = { accounts: 0, history: 0 };
  private offset = 0;
  private wiped = false;
  /** What the desktop said last time. */
  support: UsageSupport = "unknown";

  constructor(o: UsageCacheOptions) {
    this.o = o;
    this.disk = o.disk ?? memoryDisk();
    this.scope = hex(sha(utf8(JSON.stringify([o.identity, o.deviceId])))).slice(0, 32);
    this.restore();
  }

  private now = () => (this.o.now ? this.o.now() : Date.now());
  private zone = () => (this.o.offset ? this.o.offset() : utcOffset(this.now()));
  private file = (k: string) => `${this.scope}-${k}.json`;

  getState = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  private set<K extends UsageKind>(k: K, patch: Partial<UsageSlot<Data[K]>>) {
    this.state = { ...this.state, [k]: { ...this.state[k], ...patch } };
    for (const fn of this.listeners) fn();
  }

  // ---------- disk ----------

  private load(k: string): Record<string, unknown> | null {
    try {
      const raw = this.disk.read(this.file(k));
      if (!raw || raw.length > MAX_CHARS) return null;
      const o = obj(JSON.parse(raw));
      return o.v === USAGE_CACHE_VERSION && o.scope === this.scope ? o : null;
    } catch {
      return null;
    }
  }

  private save(k: string, body: object) {
    if (this.wiped) return;
    try {
      this.disk.write(this.file(k), JSON.stringify({ v: USAGE_CACHE_VERSION, scope: this.scope, ...body }));
    } catch {}
  }

  private restore() {
    const meta = this.load("meta");
    if (meta?.support === "supported" || meta?.support === "unsupported") this.support = meta.support;
    for (const k of KINDS) {
      const o = this.load(k);
      const data = o && READ[k](o.data);
      const savedAt = num(o?.saved_at);
      if (!o || !data || savedAt <= 0) continue;
      this.state = { ...this.state, [k]: { data, savedAt, loading: false, error: "" } };
      if (k === "history") this.offset = num(o.offset);
    }
  }

  /** Remembers what the desktop offers, for the next start without it. */
  learn(support: UsageSupport) {
    if (support === this.support) return;
    this.support = support;
    this.save("meta", { support });
  }

  /** Stores an answer as if it arrived at `at`. */
  put<K extends UsageKind>(k: K, data: Data[K], at = this.now(), offset = this.zone()) {
    if (this.wiped) return;
    if (k === "history") this.offset = offset;
    this.failedAt[k] = 0;
    this.save(k, { saved_at: at, offset, data });
    this.set(k, { data, savedAt: at, loading: false, error: "" });
  }

  /** Forgets everything, on disk too. Nothing more is fetched or stored. */
  wipe() {
    this.wiped = true;
    this.flights.clear();
    this.support = "unknown";
    try {
      this.disk.clear();
    } catch {}
    this.state = { accounts: empty(), history: empty() };
    for (const fn of this.listeners) fn();
  }

  /** Drops held numbers, on disk too. The next look fetches them again. */
  forget() {
    if (this.wiped) return;
    this.flights.clear();
    this.failedAt = { accounts: 0, history: 0 };
    try {
      this.disk.clear();
    } catch {}
    if (this.support !== "unknown") this.save("meta", { support: this.support });
    this.state = { accounts: empty(), history: empty() };
    for (const fn of this.listeners) fn();
  }

  // ---------- fetching ----------

  fresh(k: UsageKind): boolean {
    const s = this.state[k];
    if (!s.data) return false;
    const now = this.now();
    const age = now - s.savedAt;
    // A clock set back makes the age meaningless.
    if (age < 0 || age >= USAGE_FRESH[k]) return false;
    if (k === "history") return this.offset === this.zone();
    // A limit that reset since the reading is worth asking about.
    return !(s.data as UsageAccounts).accounts.some((a) => a.connected && a.windows.some((w) => w.resets_at !== undefined && w.resets_at > s.savedAt && w.resets_at <= now));
  }

  /** Fetches what is missing or stale. Whatever is held stays visible meanwhile. */
  ensure(kinds: UsageKind[] = KINDS): Promise<void> {
    return Promise.all(kinds.map((k) => {
      const flight = this.flights.get(k);
      if (flight) return flight.done;
      if (this.wiped || this.fresh(k) || !this.o.reachable()) return;
      const since = this.now() - this.failedAt[k];
      if (this.failedAt[k] && since >= 0 && since < RETRY_AFTER) return;
      return this.start(k, false);
    })).then(() => {});
  }

  /** Asks the desktop for new numbers regardless of age. Never rejects. */
  refresh(kinds: UsageKind[] = KINDS): Promise<void> {
    return Promise.all(kinds.map((k) => {
      if (this.wiped) return;
      const flight = this.flights.get(k);
      if (flight?.forced) return flight.done;
      // An ordinary call under way may answer from the desktop's own cache.
      if (flight) return flight.done.then(() => (this.wiped ? undefined : this.refresh([k])));
      return this.start(k, true);
    })).then(() => {});
  }

  /** The desktop is back, so an earlier failure no longer holds retries off. */
  reconnected() {
    this.failedAt = { accounts: 0, history: 0 };
  }

  private start<K extends UsageKind>(k: K, forced: boolean): Promise<void> {
    const offset = this.zone();
    const flight: Flight = { forced, done: Promise.resolve() };
    this.flights.set(k, flight);
    this.set(k, { loading: true, error: "" });
    flight.done = (async () => {
      try {
        const data = await this.o.fetch[k](forced, offset);
        if (this.flights.get(k) !== flight) return;
        this.flights.delete(k);
        this.put(k, data, this.now(), offset);
      } catch (e) {
        if (this.flights.get(k) !== flight) return;
        this.flights.delete(k);
        this.failedAt[k] = this.now();
        this.set(k, { loading: false, error: failure(e) });
      }
    })();
    return flight.done;
  }
}

function failure(e: unknown): string {
  if (e instanceof RpcError && e.code === "rate_limited") return "Refreshed too often. Try again in a moment.";
  return e instanceof Error && e.message ? e.message : "Something went wrong.";
}
