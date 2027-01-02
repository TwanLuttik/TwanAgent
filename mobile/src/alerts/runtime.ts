// Owns the paired connection outside React, so a background launch can connect
// and catch up with no screen mounted. No React Native imports.
import type { CaptainClient, CaptainRef, Credentials, CredentialStore } from "../client/types.ts";
import type { AppPrefs, PrefStore } from "../lib/prefs.ts";
import * as norm from "../protocol/normalize.ts";
import { Background, Watcher, type BackgroundEvent, type BackgroundHost, type Session } from "./background.ts";
import { bind } from "./bind.ts";
import { after as later, type After } from "./clock.ts";
import type { LiveCenter } from "./live-sink.ts";
import { anyAllowed, Notifier, type NoticeCenter, type Permission } from "./notifier.ts";
import { memoryDisk, Pipeline, type Disk, type Sink } from "./pipeline.ts";

/** A tapped notification. `captainId` is empty for a summary of several. */
export type Tap = { hostId: string; captainId: string; name: string };

export type AlertsPlatform = {
  center: NoticeCenter;
  host: BackgroundHost;
  disk: Disk;
  listen(fn: (e: BackgroundEvent | "tap") => void): void;
  /** Starts delivering events. True when the app is in the background. */
  attach(): Promise<boolean>;
  takeTap(): Tap | null;
  setViewing(captainId: string | null): void;
  openSettings(): void;
  /** Absent where Live Activities can't run. */
  live?: { center: LiveCenter; disk: Disk; openSettings(): void } | null;
};

export type RuntimeState =
  | { k: "boot" }
  /** The keychain couldn't be read. This is not the same as having no pairing. */
  | { k: "locked" }
  | { k: "none"; revoked?: boolean }
  | { k: "live"; client: CaptainClient; demo: boolean };

/** `live`: whether iOS allows Live Activities, or "none" where there are none. */
export type AlertsState = { supported: boolean; permission: Permission; canWatch: boolean; live: "none" | "on" | "off" };

/** Builds one more consumer of a pairing's pipeline. `owner` names the pairing. */
export type SinkMaker = (o: { client: CaptainClient; pipeline: Pipeline; demo: boolean; owner: string }) => Sink | null;

export type RuntimeOptions<S> = {
  store: CredentialStore;
  prefs: PrefStore<AppPrefs>;
  make(creds: Credentials, initial: S | undefined, revoked: () => void): CaptainClient;
  /** Drops what was cached for a pairing that is gone. */
  forget(): void;
  /** Null where there are no notifications or background time. */
  platform: AlertsPlatform | null;
  /** Consumers besides notifications. */
  sinks?: SinkMaker[];
  /** Fires overdue timers. */
  pump?(): void;
  after?: After;
  now?: () => number;
};

const TICK = 2000;
/** Lets the sent message land before iOS asks about notifications. */
export const ASK_AFTER = 1200;

type Live = { client: CaptainClient; demo: boolean; owner: string; session: Session | null; notifier: Notifier | null; off: () => void };

export class Runtime<S = unknown> {
  private o: RuntimeOptions<S>;
  private after: After;
  private state: RuntimeState = { k: "boot" };
  private alerts: AlertsState;
  private subs = new Set<() => void>();
  private bg: Background | null = null;
  private live: Live | null = null;
  private booting: Promise<void> | null = null;
  private attached: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private tap: Tap | null = null;
  private ticker: { cancel(): void } | null = null;
  private asked = false;
  private asking: Promise<Permission> | null = null;
  private makers: SinkMaker[];

  constructor(o: RuntimeOptions<S>) {
    this.o = o;
    this.after = o.after ?? later;
    this.makers = [...(o.sinks ?? [])];
    this.alerts = { supported: !!o.platform, permission: "undetermined", canWatch: !!o.platform?.host.canWatch, live: this.liveAllowed() };
    o.prefs.subscribe(() => this.changed());
  }

  get = () => this.state;
  getAlerts = () => this.alerts;
  subscribe = (fn: () => void) => {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  };

  /** The running pipeline, if any. */
  get pipeline(): Pipeline | null {
    return this.live?.session?.pipeline ?? null;
  }

  /** Adds a consumer to this pairing and every later one. */
  plug(make: SinkMaker) {
    this.makers.push(make);
    if (this.live?.session) this.attachSink(this.live, this.live.session.pipeline, make);
    this.bg?.update();
  }

  // ---------- life ----------

  /** Reads the pairing and connects. Safe to call again; retries after a failed read. */
  boot(): Promise<void> {
    if (this.state.k !== "boot" && this.state.k !== "locked") return Promise.resolve();
    this.booting ??= this.load().finally(() => (this.booting = null));
    return this.booting;
  }

  private attach() {
    const p = this.o.platform;
    if (!p) return Promise.resolve();
    this.attached ??= (async () => {
      p.listen((e) => this.heard(e));
      const away = await p.attach().catch(() => false);
      this.bg = new Background(p.host, !away, this.after);
      this.tap = p.takeTap();
    })();
    return this.attached;
  }

  private async load() {
    await this.attach();
    const [read] = await Promise.all([
      this.o.store.load().then((creds) => ({ creds }), () => null),
      this.o.prefs.reload(),
      this.check(),
    ]);
    // Something else took over meanwhile.
    if (this.state.k !== "boot" && this.state.k !== "locked") return;
    if (!read) return this.set({ k: "locked" });
    if (read.creds) return this.enter(read.creds);
    this.forget();
    this.set({ k: "none" });
  }

  /** Starts over with a new pairing, already saved. */
  async join(creds: Credentials, initial?: S) {
    await this.attach();
    this.live?.client.usage.wipe();
    this.drop(true);
    this.forget();
    this.enter(creds, initial);
  }

  /** Runs a demo client. A stored pairing is left alone. */
  async play(client: CaptainClient) {
    await this.attach();
    this.drop(!!this.live?.demo);
    this.run(client, "demo", true);
  }

  /** Ends the current connection. `forget` also erases what was seen. */
  leave(forget = true) {
    this.drop(forget);
    this.set({ k: "none" });
  }

  /**
   * The screen became active. `back` says it returns from the background.
   * Covers a launch the platform took for a background one.
   */
  shown(back: boolean) {
    if (this.state.k === "locked") void this.boot();
    void this.o.prefs.reload();
    if (this.bg && !this.bg.foreground) return this.heard("foreground");
    void this.check();
    // With a platform, returning from the background is handled there.
    if (back && !this.live?.session) this.live?.client.resume();
  }

  private enter(creds: Credentials, initial?: S) {
    let client: CaptainClient | null = null;
    client = this.o.make(creds, initial, () => {
      if (!client || this.live?.client !== client) return;
      this.drop(true);
      this.set({ k: "none", revoked: true });
    });
    this.run(client, `${creds.identity}:${creds.device_id}`, false);
  }

  private run(client: CaptainClient, owner: string, demo: boolean) {
    const live: Live = { client, demo, owner, session: null, notifier: null, off: () => {} };
    this.live = live;
    const p = this.o.platform;
    const bg = this.bg;
    if (p && bg && client.feed) {
      const prefs = () => this.o.prefs.get();
      const pipeline = new Pipeline({ owner, disk: demo ? memoryDisk() : p.disk, now: this.o.now });
      // Until the stored choice is read, assume nothing is wanted.
      const granted = () => this.alerts.permission === "granted" && this.o.prefs.loaded;
      const notifier = new Notifier({ center: p.center, prefs, granted, after: this.after, now: this.o.now });
      const watcher = new Watcher({ host: p.host, on: () => prefs().keepWatching && pipeline.wants(), after: this.after, now: this.o.now });
      pipeline.attach(notifier);
      pipeline.attach({
        frame: () => {},
        presence: (h) => p.setViewing(h.foreground ? h.viewing : null),
        acted: (a) => {
          if (a.kind !== "stop" && !demo) this.maybeAsk(live);
        },
      });
      pipeline.attach(watcher);
      for (const m of this.makers) this.attachSink(live, pipeline, m);
      live.notifier = notifier;
      live.session = { feed: client.feed, start: () => client.start(), resume: () => client.resume(), pipeline, watcher, suspends: !demo };
      live.off = bind(client, pipeline, () => this.o.prefs.loaded && bg.update());
      bg.use(live.session, this.o.prefs.loaded);
      this.pace();
    } else client.start();
    this.set({ k: "live", client, demo });
  }

  private attachSink(live: Live, pipeline: Pipeline, make: SinkMaker) {
    const s = make({ client: live.client, pipeline, demo: live.demo, owner: live.owner });
    if (s) pipeline.attach(s);
  }

  private drop(forget: boolean) {
    const live = this.live;
    if (!live) return;
    this.live = null;
    this.tap = null;
    live.off();
    if (live.session) {
      void live.session.pipeline.close(forget || live.demo);
      this.o.platform?.setViewing(null);
      this.bg?.use(null);
    }
    live.client.stop();
    this.pace();
  }

  private forget() {
    this.tap = null;
    this.o.forget();
    const p = this.o.platform;
    if (!p) return;
    try {
      p.disk.clear();
    } catch {}
    void p.center.clearAll().catch(() => {});
    if (p.live) {
      try {
        p.live.disk.clear();
      } catch {}
      void p.live.center.end(null, 0).catch(() => {});
    }
    this.bg?.use(null);
  }

  // ---------- background ----------

  private heard(e: BackgroundEvent | "tap") {
    if (e === "tick") {
      this.o.pump?.();
      void this.bg?.handle("tick");
      return;
    }
    if (e === "tap") {
      this.tap = this.o.platform?.takeTap() ?? this.tap;
      if (this.state.k === "none") this.tap = null;
      return this.tell();
    }
    if (e === "refresh") {
      // Not queued: a refresh takes seconds, and returning to the app must cut in.
      void this.attach().then(async () => {
        await this.boot();
        await Promise.all([this.o.prefs.reload(), this.check()]);
        if (this.state.k === "locked" || (this.live && !this.o.prefs.loaded)) return this.o.platform?.host.refreshed(false);
        await this.bg?.handle("refresh");
      }).catch(() => this.o.platform?.host.refreshed(false));
      return;
    }
    this.queue = this.queue
      .then(async () => {
        await this.attach();
        const bg = this.bg!;
        if (e === "foreground") {
          const was = bg.foreground;
          await bg.handle(e);
          this.pace();
          if (was) return;
          if (this.state.k === "locked") await this.boot();
          else await Promise.all([this.o.prefs.reload(), this.check()]);
          return;
        }
        const done = bg.handle(e);
        this.pace();
        await done;
      })
      .catch(() => {});
  }

  /** In the foreground JavaScript keeps time. Away, the platform does. */
  private pace() {
    const want = !!this.live?.session && !!this.bg?.foreground;
    if (want === !!this.ticker) return;
    this.ticker?.cancel();
    this.ticker = null;
    if (!want) return;
    const next = () => {
      this.ticker = this.after(TICK, () => {
        void this.bg?.handle("tick");
        next();
      });
    };
    next();
  }

  // ---------- permission ----------

  private async check() {
    const p = this.o.platform;
    if (!p) return;
    const live = this.liveAllowed();
    if (live !== this.alerts.live) {
      this.alerts = { ...this.alerts, live };
      this.changed();
      this.tell();
    }
    this.allow(await p.center.permission().catch(() => this.alerts.permission));
  }

  private liveAllowed(): AlertsState["live"] {
    const l = this.o.platform?.live;
    return !l ? "none" : l.center.enabled() ? "on" : "off";
  }

  private allow(permission: Permission) {
    if (permission === this.alerts.permission) return;
    this.alerts = { ...this.alerts, permission };
    this.changed();
    this.tell();
  }

  private changed() {
    // Before the pairing and prefs are known, leave what the platform remembers alone.
    if (this.state.k === "boot" || this.state.k === "locked" || (this.live && !this.o.prefs.loaded)) return;
    this.live?.notifier?.refresh();
    this.pipeline?.refresh();
    this.bg?.update();
  }

  /** Asks iOS for permission when it hasn't been asked. */
  ask(): Promise<Permission> {
    const p = this.o.platform;
    if (!p) return Promise.resolve("denied");
    this.asked = true;
    this.asking ??= p.center
      .request()
      .catch(() => this.alerts.permission)
      .then((r) => {
        this.asking = null;
        this.allow(r);
        return r;
      });
    return this.asking;
  }

  /** The first work started from the phone is when a notification makes sense. */
  private maybeAsk(live: Live) {
    const due = () => this.live === live && !this.asked && this.alerts.permission === "undetermined" && !!this.bg?.foreground && this.o.prefs.loaded && anyAllowed(this.o.prefs.get());
    if (due()) this.after(ASK_AFTER, () => due() && void this.ask());
  }

  openSettings(about: "alerts" | "live" = "alerts") {
    if (about === "live") this.o.platform?.live?.openSettings();
    else this.o.platform?.openSettings();
  }

  // ---------- navigation ----------

  /** Which captain's chat is on screen. */
  view(client: CaptainClient, captainId: string | null) {
    if (this.live?.client === client) this.pipeline?.setPresence({ viewing: captainId });
  }

  /** A link asked for a captain. Held until navigation takes it. */
  open(t: Tap) {
    if (this.state.k === "none") return;
    this.tap = t;
    this.tell();
  }

  get tapped() {
    return this.live ? this.tap : null;
  }

  takeTap(client: CaptainClient): Tap | null {
    if (this.live?.client !== client) return null;
    const t = this.tap;
    this.tap = null;
    return t;
  }

  private set(s: RuntimeState) {
    this.state = s;
    this.tell();
  }

  private tell() {
    for (const fn of this.subs) fn();
  }
}

/** The captain a tap is about. Before its host answers, the stored host and name stand in. */
export function targetOf(t: Tap, known: readonly CaptainRef[]): CaptainRef | null {
  if (!t.captainId) return null;
  return known.find((r) => r.captain.id === t.captainId) ?? { hostId: t.hostId, captain: norm.captain({ id: t.captainId, name: t.name }) };
}
