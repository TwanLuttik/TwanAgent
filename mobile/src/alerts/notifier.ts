// The sink that posts local notifications.
import type { AppPrefs } from "../lib/prefs.ts";
import { after as later, type After, type Timer } from "./clock.ts";
import { hold, NOTHING, notices, release, type Held, type Notice, type Rung } from "./coalesce.ts";
import { isAsk, type CaptainEvent, type Category } from "./events.ts";
import type { Frame, Presence, Sink } from "./pipeline.ts";

export type Permission = "granted" | "denied" | "undetermined";

/** What the platform provides. */
export interface NoticeCenter {
  permission(): Promise<Permission>;
  request(): Promise<Permission>;
  post(n: Notice): Promise<void>;
  /** Removes delivered notifications about this captain. */
  clear(captainId: string): Promise<void>;
  clearAll(): Promise<void>;
}

export type AlertPrefs = Pick<AppPrefs, "alerts" | "alertReplies" | "alertAttention" | "alertFailures">;

export const PREF: Record<Category, keyof AlertPrefs> = { replies: "alertReplies", attention: "alertAttention", failures: "alertFailures" };
export const allows = (p: AlertPrefs, c: Category) => p.alerts && p[PREF[c]];
export const anyAllowed = (p: AlertPrefs) => p.alerts && (p.alertReplies || p.alertAttention || p.alertFailures);

export class Notifier implements Sink {
  private center: NoticeCenter;
  private prefs: () => AlertPrefs;
  private granted: () => boolean;
  private after: After;
  private now: () => number;
  private held: Held = NOTHING;
  private timer: Timer | null = null;
  private rung: Rung = new Map();
  private here: Presence = { foreground: true, viewing: null };
  /** What was last posted per captain in this run. */
  private shown = new Map<string, CaptainEvent>();
  private queue: Promise<void> = Promise.resolve();

  constructor(o: { center: NoticeCenter; prefs: () => AlertPrefs; granted: () => boolean; after?: After; now?: () => number }) {
    this.center = o.center;
    this.prefs = o.prefs;
    this.granted = o.granted;
    this.after = o.after ?? later;
    this.now = o.now ?? Date.now;
  }

  wants() {
    return this.granted() && anyAllowed(this.prefs());
  }

  get pending() {
    return this.held.events.length > 0;
  }

  private visible(id: string) {
    return this.here.foreground && this.here.viewing === id;
  }
  private wanted(e: CaptainEvent) {
    return this.granted() && allows(this.prefs(), e.category) && !this.visible(e.captainId);
  }

  presence(p: Presence) {
    const before = this.here.foreground ? this.here.viewing : null;
    this.here = p;
    const id = p.foreground ? p.viewing : null;
    if (!id || id === before) return;
    this.drop((e) => e.captainId === id);
    this.rung.delete(id);
    void this.clear(id);
  }

  frame(f: Frame) {
    for (const s of f.settled) {
      const about = (e: CaptainEvent) => e.captainId === s.captainId && (s.why === "gone" || (s.why === "answered") === isAsk(e.kind));
      this.drop(about);
      const shown = this.shown.get(s.captainId);
      // From an earlier run it is unknown what was shown; reading it elsewhere settles it either way.
      if (shown ? about(shown) : s.why !== "answered") void this.clear(s.captainId);
    }
    if (!f.events.length) return;
    const muted = new Set(f.captains.filter((a) => a.captain.news?.muted).map((a) => a.captain.id));
    const events = f.events.filter((e) => !muted.has(e.captainId) && this.wanted(e));
    if (!events.length) return;
    this.held = hold(this.held, events, this.now());
    this.arm();
  }

  /** Preferences changed. */
  refresh() {
    this.drop((e) => !this.wanted(e));
    if (!anyAllowed(this.prefs()) && this.shown.size) {
      this.shown.clear();
      void this.enqueue(() => this.center.clearAll());
    }
  }

  flush() {
    this.timer?.cancel();
    this.timer = null;
    const events = this.held.events.filter((e) => this.wanted(e));
    this.held = NOTHING;
    if (events.length) {
      for (const e of events) this.shown.set(e.captainId, e);
      const out = notices(events, this.now(), this.rung);
      for (const n of out) void this.enqueue(() => (n.captainId && this.visible(n.captainId) ? undefined : this.center.post(n)));
    }
    return this.queue;
  }

  reset() {
    this.drop(() => true);
    this.shown.clear();
    this.rung.clear();
    return this.enqueue(() => this.center.clearAll());
  }

  private clear(id: string) {
    this.shown.delete(id);
    return this.enqueue(() => this.center.clear(id));
  }

  private enqueue(fn: () => void | Promise<void>) {
    this.queue = this.queue.then(fn).catch(() => {});
    return this.queue;
  }

  private drop(which: (e: CaptainEvent) => boolean) {
    const next = release(this.held, which);
    if (next === this.held) return;
    this.held = next;
    if (!next.events.length) {
      this.timer?.cancel();
      this.timer = null;
    }
  }

  private arm() {
    this.timer?.cancel();
    this.timer = this.after(Math.max(0, this.held.due - this.now()), () => {
      this.timer = null;
      void this.flush();
    });
  }
}
