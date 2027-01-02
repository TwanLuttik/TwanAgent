// Decides when the connection runs while the app is off screen.
import type { ClientFeed } from "../client/types.ts";
import { after as later, sleep, type After } from "./clock.ts";
import type { Frame, Pipeline, Sink } from "./pipeline.ts";
import { watchFor, type UserAction, type Watch } from "./work.ts";

/** The platform's background time. */
export interface BackgroundHost {
  /** Whether iOS 26 continued processing exists here. */
  canWatch: boolean;
  /** Tells the platform whether leaving the app should hold on to background time. */
  arm(o: { linger: boolean; refresh: boolean }): void;
  /** Gives back the time held since leaving the app. */
  release(): void;
  /** Ends a background refresh. */
  refreshed(ok: boolean): void;
  /** Asks to keep running for work the user started. Only works in the foreground. */
  watch(w: Watch): Promise<boolean>;
  progress(w: Watch): void;
  unwatch(ok: boolean): void;
}

export type BackgroundEvent = "foreground" | "background" | "expiring" | "refresh" | "refreshExpired" | "watchEnded" | "tick";

/** Longest a refresh waits for hosts. iOS allows about 30 seconds in all. */
export const REFRESH_LIMIT = 20000;
/** Lets lists from several hosts land before a refresh ends. */
const GATHER = 1500;
/** Work must run this long before the system's progress view is asked for. */
export const WATCH_AFTER = 4000;
const WATCH_EVERY = 5000;

type Mode = "foreground" | "lingering" | "refreshing" | "asleep";

/** Keeps one continued-processing task for all work started from the phone. */
export class Watcher implements Sink {
  private host: BackgroundHost;
  private on: () => boolean;
  private after: After;
  private now: () => number;
  private state: "off" | "waiting" | "asking" | "on" = "off";
  private cancel: (() => void) | null = null;
  private sentAt = 0;
  private last: Watch | null = null;
  private failed = false;
  private foreground = true;
  private frameNow: Frame | null = null;

  constructor(o: { host: BackgroundHost; on: () => boolean; after?: After; now?: () => number }) {
    this.host = o.host;
    this.on = o.on;
    this.after = o.after ?? later;
    this.now = o.now ?? Date.now;
  }

  get running() {
    return this.state === "on";
  }
  wants() {
    return this.host.canWatch && this.on();
  }
  presence(p: { foreground: boolean }) {
    this.foreground = p.foreground;
  }

  acted(a: UserAction) {
    if (a.kind === "stop" || !this.wants() || this.state !== "off") return;
    this.state = "waiting";
    this.failed = false;
    // Quick replies need no system UI.
    this.cancel = this.after(WATCH_AFTER, () => void this.ask()).cancel;
  }

  private view(): Watch | null {
    const items = (this.frameNow?.captains ?? []).filter((a) => a.mine && a.phase === "working");
    return watchFor(items.map((a) => ({ name: a.captain.name, status: a.captain.status_text, progress: a.progress })));
  }

  private async ask() {
    this.cancel = null;
    const w = this.view();
    if (!w || !this.wants() || !this.foreground) {
      this.state = "off";
      return;
    }
    this.state = "asking";
    const ok = await this.host.watch(w).catch(() => false);
    if ((this.state as string) !== "asking") {
      if (ok) this.host.unwatch(true);
      return;
    }
    this.state = ok ? "on" : "off";
    this.last = w;
    this.sentAt = this.now();
  }

  frame(f: Frame) {
    this.frameNow = f;
    if (f.ended.some((e) => e.outcome === "failed")) this.failed = true;
    if (this.state === "off") return;
    const w = this.view();
    const following = f.captains.some((a) => a.mine);
    if (!this.wants() || (!following && (this.state !== "waiting" || f.ended.length))) return this.stop(!this.failed);
    if (this.state !== "on" || !w) return;
    const now = this.now();
    if (now - this.sentAt < WATCH_EVERY && w.title === this.last?.title) return;
    // The bar never runs backwards, even when another captain joins.
    const next = { ...w, progress: Math.max(w.progress, this.last?.progress ?? 0) };
    this.last = next;
    this.sentAt = now;
    this.host.progress(next);
  }

  /** The system or the user ended it. */
  ended() {
    if (this.state === "on" || this.state === "asking") this.state = "off";
  }

  stop(ok = true) {
    this.cancel?.();
    this.cancel = null;
    if (this.state === "on") this.host.unwatch(ok);
    this.state = "off";
    this.last = null;
  }

  reset() {
    this.stop(true);
  }
}

/** One pairing's connection and pipeline, as the background controller sees them. */
export type Session = { feed: ClientFeed; start(): void; /** Checks live connections on return. */ resume?(): void; pipeline: Pipeline; watcher: Watcher; /** False keeps connections open, as for the demo. */ suspends: boolean };

export class Background {
  private host: BackgroundHost;
  private after: After;
  private mode: Mode;
  private session: Session | null = null;
  private armed = "";
  private round = 0;
  private idle = 0;

  constructor(host: BackgroundHost, foreground: boolean, after: After = later) {
    this.host = host;
    this.after = after;
    this.mode = foreground ? "foreground" : "asleep";
  }

  get foreground() {
    return this.mode === "foreground";
  }

  /** Follows this session, starting its connection unless the app is asleep. */
  use(s: Session | null, arm = true) {
    this.session?.watcher.stop();
    this.session = s;
    this.round++;
    if (s) {
      const away = this.mode !== "foreground";
      s.pipeline.setPresence({ foreground: !away });
      s.feed.setBackground(away);
      if (!away || !s.suspends) s.start();
    }
    if (arm) this.update();
  }

  /** Re-reads whether background time is wanted. */
  update() {
    const s = this.session;
    const wants = !!s && s.suspends && s.pipeline.wants();
    const linger = wants && s!.pipeline.active();
    const key = `${linger}${wants}`;
    if (key !== this.armed) {
      this.armed = key;
      this.host.arm({ linger, refresh: wants });
    }
    if (s && !s.watcher.wants()) s.watcher.stop();
  }

  async handle(e: BackgroundEvent) {
    const s = this.session;
    switch (e) {
      case "foreground": {
        if (this.mode === "foreground") return;
        const was = this.mode;
        this.mode = "foreground";
        this.round++;
        if (was === "refreshing") this.host.refreshed(true);
        if (!s) return;
        s.feed.setBackground(false);
        s.pipeline.setPresence({ foreground: true });
        if (was === "asleep" && s.suspends) s.start();
        else if (s.resume) s.resume();
        else void s.feed.sync(10000);
        return;
      }
      case "background": {
        if (this.mode !== "foreground") return;
        this.mode = "lingering";
        this.idle = 0;
        if (!s) return this.sleep();
        s.feed.setBackground(true);
        s.pipeline.setPresence({ foreground: false });
        if (!s.suspends) return;
        if (!s.watcher.running && !(s.pipeline.wants() && s.pipeline.active())) return this.sleep();
        return;
      }
      case "tick": {
        if (!s || this.mode === "asleep") return;
        s.pipeline.tick();
        if (this.mode === "foreground") return this.update();
        if (this.mode !== "lingering" || !s.suspends || s.watcher.running) return;
        // A short grace covers the gap between one step ending and the next starting.
        this.idle = s.pipeline.wants() && s.pipeline.active() ? 0 : this.idle + 1;
        if (this.idle >= 3) await this.sleep();
        return;
      }
      case "expiring":
        if (this.mode === "lingering" && !s?.watcher.running) await this.sleep();
        else this.host.release();
        return;
      case "watchEnded":
        s?.watcher.ended();
        if (this.mode === "lingering" && s?.suspends) await this.sleep();
        return;
      case "refresh":
        return this.refresh();
      case "refreshExpired":
        if (this.mode === "refreshing") await this.sleep(false);
        return;
    }
  }

  private async refresh() {
    const s = this.session;
    if (this.mode !== "asleep") {
      // Already connected.
      if (s && this.mode === "lingering") await s.feed.sync(REFRESH_LIMIT);
      return this.host.refreshed(true);
    }
    if (!s || !s.pipeline.wants()) {
      this.update();
      return this.host.refreshed(true);
    }
    this.mode = "refreshing";
    const round = ++this.round;
    const ok = await s.feed.sync(REFRESH_LIMIT).catch(() => false);
    if (round !== this.round) return;
    if (ok) await sleep(GATHER, this.after);
    if (round !== this.round) return;
    await this.sleep(ok);
  }

  /** Delivers what is held, closes connections, and hands time back. */
  private async sleep(ok?: boolean) {
    const was = this.mode;
    const round = ++this.round;
    const s = this.session;
    if (s) {
      await s.pipeline.flush();
      if (round !== this.round) return;
      if (s.suspends) s.feed.suspend();
    }
    this.mode = "asleep";
    if (was === "refreshing") this.host.refreshed(ok ?? true);
    else this.host.release();
  }
}
