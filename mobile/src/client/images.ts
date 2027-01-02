import { RpcError } from "../protocol/connection.ts";
import type { ImageData } from "../protocol/types.ts";

export type Picture = { uri: string; width: number; height: number };

const BUDGET = 24 * 1024 * 1024;
const AT_ONCE = 2;

/** Pictures fetched over the gateway, a few at a time, kept in memory only. */
export class Pictures {
  private held = new Map<string, Picture>();
  private size = 0;
  private loading = new Map<string, Promise<Picture>>();
  private queue: (() => void)[] = [];
  private active = 0;

  peek(key: string): Picture | undefined {
    return this.held.get(key);
  }

  get(key: string, fetch: () => Promise<ImageData>): Promise<Picture> {
    const hit = this.held.get(key);
    if (hit) {
      this.held.delete(key);
      this.held.set(key, hit);
      return Promise.resolve(hit);
    }
    let p = this.loading.get(key);
    if (!p) {
      p = this.turn(fetch)
        .then((d) => {
          const pic = { uri: `data:${d.mime};base64,${d.data}`, width: d.width, height: d.height };
          this.held.set(key, pic);
          this.size += pic.uri.length;
          for (const [k, old] of this.held) {
            if (this.size <= BUDGET || k === key) break;
            this.held.delete(k);
            this.size -= old.uri.length;
          }
          return pic;
        })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, p);
    }
    return p;
  }

  clear() {
    this.held.clear();
    this.size = 0;
  }

  private async turn(fetch: () => Promise<ImageData>): Promise<ImageData> {
    if (this.active >= AT_ONCE) await new Promise<void>((go) => this.queue.push(go));
    else this.active++;
    try {
      for (let tries = 0; ; tries++) {
        try {
          return await fetch();
        } catch (e) {
          if (!(e instanceof RpcError && e.code === "rate_limited") || tries >= 3) throw e;
          await new Promise((r) => setTimeout(r, 600 * (tries + 1)));
        }
      }
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}
