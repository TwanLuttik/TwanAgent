// The sink that keeps one Live Activity for all active captain work.
import { after as later, type After, type Timer } from "./clock.ts";
import { hash } from "./events.ts";
import { dismiss, due, EMPTY, engaged, finalFor, follow, gapFor, lingerFor, nextChange, ranked, restore, sameState, save, settleAll, stateFor, woke, type Board, type LiveState, type Track } from "./live.ts";
import type { Disk, Frame, Presence, Sink } from "./pipeline.ts";
import type { UserAction } from "./work.ts";

/** What the platform provides. There is at most one activity. */
export interface LiveCenter {
  /** The app's URL scheme. */
  scheme: string;
  /** Whether iOS allows Live Activities for this app. */
  enabled(): boolean;
  /** Removes extras and finished leftovers, and returns the one still running. */
  adopt(): Promise<{ owner: string; state: LiveState } | null>;
  /** `later` when iOS won't start one right now, as in the background. */
  start(owner: string, state: LiveState, staleAt: number): Promise<"ok" | "later" | "off">;
  /** False when the activity is gone. */
  update(state: LiveState, staleAt: number): Promise<boolean>;
  /** With a state and `linger`, leaves that state up for a while. */
  end(state: LiveState | null, linger: number): Promise<void>;
  /** The user swiped it away. */
  onDismiss(fn: () => void): () => void;
}

/** After this long without word, iOS marks the activity out of date. */
export const STALE_AFTER = 15 * 60000;
/** How often an unchanged activity is confirmed. */
export const CONFIRM = 5 * 60000;
const RETRY = 10000;
/** iOS ends activities by itself after eight hours. */
const SYSTEM_LIMIT = 8 * 3600000 - 5 * 60000;

export class LiveSink implements Sink {
  private center: LiveCenter;
  private disk: Disk;
  private on: () => boolean | null;
  private after: After;
  private now: () => number;
  private owner: string;
  private tag: string;
  private board: Board;
  private last: Frame | null = null;
  private here: Presence = { foreground: true, viewing: null };
  private shown: LiveState | null = null;
  private startedAt: number;
  private sentAt = 0;
  private retryAt = 0;
  private over: Track[] = [];
  private timer: Timer | null = null;
  private queue: Promise<void>;
  private queued = false;
  private starting = false;
  private urgent = false;
  private saved = "";
  private closed = false;
  private off: () => void;

  /** `on` is null while the preference isn't known. */
  constructor(o: { center: LiveCenter; disk: Disk; owner: string; on: () => boolean | null; after?: After; now?: () => number }) {
    this.center = o.center;
    this.disk = o.disk;
    this.on = o.on;
    this.after = o.after ?? later;
    this.now = o.now ?? Date.now;
    this.owner = o.owner;
    // The system keeps this, so it carries no identity.
    this.tag = hash(o.owner).toString(36);
    let raw: string | null = null;
    try {
      raw = o.disk.read();
    } catch {}
    const r = restore(raw, o.owner, this.now());
    this.board = r.board;
    this.startedAt = r.shown;
    this.off = o.center.onDismiss(() => void this.enqueue(() => this.dismissed()));
    this.queue = Promise.resolve()
      .then(() => this.adopt())
      .catch(() => {});
  }

  /** Whether an activity is up, or was left up by the last run. */
  get showing() {
    return this.startedAt > 0;
  }

  wants() {
    if (this.closed || this.on() !== true) return false;
    // Leaving right after sending: the activity may still be on its way up.
    return this.showing || (this.starting && this.center.enabled());
  }

  private async adopt() {
    const left = await this.center.adopt();
    if (this.closed) return;
    if (left && left.owner === this.tag && this.on() !== false) {
      this.shown = left.state;
      this.startedAt ||= this.now();
      this.sentAt = left.state.updated * 1000;
      return;
    }
    if (left) await this.center.end(null, 0);
    // Left running and now missing: the user removed it while the app wasn't running.
    else if (this.startedAt && this.now() - this.startedAt < SYSTEM_LIMIT && this.center.enabled()) this.board = dismiss(this.board);
    this.startedAt = 0;
    this.keep();
  }

  private get viewing() {
    return this.here.foreground ? this.here.viewing : null;
  }

  presence(p: Presence) {
    const back = p.foreground && !this.here.foreground;
    const leaving = !p.foreground && this.here.foreground;
    this.here = p;
    if (back) {
      this.board = woke(this.board);
      this.retryAt = 0;
    }
    this.advance();
    return this.kick(leaving);
  }

  acted(a: UserAction) {
    if (a.kind !== "stop") {
      this.board = engaged(this.board, a.captainId, this.now());
      this.retryAt = 0;
    }
  }

  frame(f: Frame) {
    if (this.closed) return;
    this.last = f;
    this.take(follow(this.board, f, this.viewing));
    return this.kick();
  }

  refresh() {
    this.retryAt = 0;
    return this.kick();
  }

  flush() {
    this.take(settleAll(this.board));
    return this.kick(true);
  }

  reset() {
    this.closed = true;
    this.off();
    this.disarm();
    this.board = EMPTY;
    this.shown = null;
    this.startedAt = 0;
    try {
      this.disk.clear();
    } catch {}
    return this.enqueue(() => this.center.end(null, 0));
  }

  /** Resolves once queued work is done. */
  async idle() {
    let q: Promise<void>;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue);
  }

  private advance() {
    if (this.last) this.take(follow(this.board, { ...this.last, at: this.now(), events: [], ended: [], settled: [] }, this.viewing));
  }

  private take(b: Board) {
    const over = b.tracks.filter((t) => t.state === "over");
    if (over.length && this.showing) this.over.push(...over);
    this.board = over.length ? { ...b, tracks: b.tracks.filter((t) => t.state !== "over") } : b;
  }

  private enqueue(fn: () => void | Promise<void>) {
    this.queue = this.queue.then(fn).catch(() => {});
    return this.queue;
  }

  private kick(urgent = false) {
    this.urgent ||= urgent;
    if (!this.shown && this.here.foreground && this.now() >= this.retryAt) this.starting = due(ranked(this.board), this.now()).now;
    if (this.queued) return this.queue;
    this.queued = true;
    return this.enqueue(async () => {
      this.queued = false;
      const now = this.urgent;
      this.urgent = false;
      if (this.closed) return;
      this.disarm();
      const wait = await this.sync(now).finally(() => (this.starting = false));
      this.keep();
      const next = [wait, nextChange(this.board, this.now())].filter((w) => w > 0);
      if (next.length && !this.closed) {
        this.timer = this.after(Math.max(50, Math.min(...next)), () => {
          this.timer = null;
          this.advance();
          void this.kick();
        });
      }
    });
  }

  private disarm() {
    this.timer?.cancel();
    this.timer = null;
  }

  private keep() {
    if (this.closed) return;
    const text = save(this.board, this.owner, this.startedAt);
    if (text === this.saved) return;
    this.saved = text;
    try {
      this.disk.write(text);
    } catch {}
  }

  private dismissed() {
    if (this.closed || !this.shown) return;
    if (this.now() - this.startedAt < SYSTEM_LIMIT && this.center.enabled()) this.board = dismiss(this.board);
    this.shown = null;
    this.startedAt = 0;
    this.over = [];
    this.keep();
  }

  private async finish(state: LiveState | null, linger: number) {
    this.shown = null;
    this.startedAt = 0;
    this.over = [];
    this.keep();
    await this.center.end(linger > 0 ? state : null, linger);
  }

  /** Brings the activity in line. Returns when to look again, or 0. */
  private async sync(urgent: boolean): Promise<number> {
    const on = this.on();
    if (on === null) return 0;
    if (!on) {
      if (this.shown) await this.finish(null, 0);
      return 0;
    }
    const now = this.now();
    const fg = this.here.foreground;
    const list = ranked(this.board, { current: this.shown?.id, viewing: this.viewing });

    if (!this.shown) {
      this.over = [];
      // iOS starts activities only for an app on screen.
      if (!fg || !this.center.enabled()) return 0;
      const d = due(list, now);
      if (!d.now) return d.wait;
      if (now < this.retryAt) return this.retryAt - now;
      const state = stateFor(list.filter((t) => t.a && !t.away), this.center.scheme, now);
      if (!state) return 0;
      const r = await this.center.start(this.tag, state, now + STALE_AFTER);
      if (r !== "ok") {
        this.retryAt = now + RETRY;
        return r === "later" ? RETRY : 0;
      }
      this.shown = state;
      this.startedAt = this.sentAt = now;
      return CONFIRM;
    }

    if (!list.length) {
      // Nothing heard yet after a relaunch.
      if (!this.last && !this.over.length) return 0;
      const state = finalFor(this.over, this.shown.id, this.center.scheme, now);
      await this.finish(state, lingerFor(state, fg));
      return 0;
    }
    this.over = [];
    // While reconnecting, what is shown beats a guess.
    if (list[0].away || !list[0].a) return 0;
    const state = stateFor(list, this.center.scheme, now);
    if (!state) return 0;
    const age = now - this.sentAt;
    if (sameState(this.shown, state)) {
      if (age < CONFIRM) return CONFIRM - age;
    } else if (!urgent) {
      const gap = gapFor(this.shown, state, fg);
      if (age < gap) return gap - age;
    }
    if (await this.center.update(state, now + STALE_AFTER)) {
      this.shown = state;
      this.sentAt = now;
      return CONFIRM;
    }
    this.dismissed();
    return 0;
  }
}
