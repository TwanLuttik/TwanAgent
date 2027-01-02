import { RpcError } from "../protocol/connection.ts";
import type { Doc, DocData } from "../protocol/types.ts";

/** What it takes to open a document. `name` and `path` only fill the header while it loads. */
export type DocRef = Pick<Doc, "id" | "name" | "path" | "member_id">;

const MAX_DOCS = 16;
const BUDGET = 2 * 1024 * 1024;

/** Hosts allow a burst of 20 reads, one more per second, and 3 at a time. This stays just inside. */
export type DocPace = { burst: number; every: number; atOnce: number };
const PACE: DocPace = { burst: 18, every: 1100, atOnce: 3 };
const busy = () => new RpcError("rate_limited", "Too many files are opening. Try again shortly.");
const limited = (e: unknown) => e instanceof RpcError && e.code === "rate_limited";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The file is gone or no longer shared, so an older copy shouldn't linger. */
export const docGone = (e: unknown) => e instanceof RpcError && !e.transport && (e.code === "not_found" || e.code === "forbidden");

const same = (a: DocData, b: DocData) =>
  a.text === b.text && a.bytes === b.bytes && a.modified_at === b.modified_at && a.name === b.name && a.path === b.path && a.truncated === b.truncated && JSON.stringify(a.docs ?? []) === JSON.stringify(b.docs ?? []);

/** Recently read documents, in memory only. Every `get` asks the host again, unless that would pass its limit. */
export class Docs {
  private held = new Map<string, DocData>();
  private size = 0;
  private loading = new Map<string, Promise<DocData>>();
  private epoch = 0;
  private pace: DocPace;
  private tokens: number;
  private filled = Date.now();
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(pace: DocPace = PACE) {
    this.pace = pace;
    this.tokens = pace.burst;
  }

  peek(key: string): DocData | undefined {
    return this.held.get(key);
  }

  /** Answers with the held object itself when nothing changed. */
  get(key: string, fetch: () => Promise<DocData>): Promise<DocData> {
    let p = this.loading.get(key);
    if (p) return p;
    const epoch = this.epoch;
    p = this.turn(key, fetch)
      .then(
        (d) => {
          if (epoch !== this.epoch) return d;
          const old = this.held.get(key);
          const kept = old && same(old, d) ? old : d;
          this.drop(key);
          this.held.set(key, kept);
          this.size += kept.text.length;
          for (const k of this.held.keys()) {
            if ((this.held.size <= MAX_DOCS && this.size <= BUDGET) || k === key) break;
            this.drop(k);
          }
          return kept;
        },
        (e) => {
          if (epoch === this.epoch && docGone(e)) this.drop(key);
          throw e;
        },
      )
      .finally(() => {
        if (this.loading.get(key) === p) this.loading.delete(key);
      });
    this.loading.set(key, p);
    return p;
  }

  clear() {
    this.epoch++;
    this.held.clear();
    this.loading.clear();
    this.size = 0;
  }

  private take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.pace.burst, this.tokens + Math.max(0, now - this.filled) / this.pace.every);
    this.filled = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }

  /** One read within the host's limits. A held copy stands in when they are reached. */
  private async turn(key: string, fetch: () => Promise<DocData>): Promise<DocData> {
    const epoch = this.epoch;
    const held = () => (epoch === this.epoch ? this.held.get(key) : undefined);
    if (this.active >= this.pace.atOnce) await new Promise<void>((go) => this.queue.push(go));
    else this.active++;
    try {
      for (let tries = 0; ; tries++) {
        if (epoch !== this.epoch) throw new RpcError("unavailable", "No captain is open.", true);
        let failure: unknown = busy();
        if (this.take()) {
          try {
            return await fetch();
          } catch (e) {
            if (!limited(e)) throw e;
            failure = e;
          }
        }
        const old = held();
        if (old) return old;
        if (tries >= 1) throw failure;
        await wait(this.pace.every);
      }
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  private drop(key: string) {
    const old = this.held.get(key);
    if (!old) return;
    this.held.delete(key);
    this.size -= old.text.length;
  }
}
