// The one stream of captain activity. Everything that shows captains outside the
// app (notifications, the Live Activity) plugs in as a `Sink`.
// No React Native imports.
import type { Captain, Live, Member, Plan } from "../protocol/types.ts";
import { detect, emptyMemory, parseMemory, phaseOf, type CaptainEvent, type Memory, type Phase, type Settled } from "./events.ts";
import { advance, begin, progressOf, type Job, type Outcome, type UserAction } from "./work.ts";

/** One host's full list, as it just arrived. */
export type HostList = { hostId: string; captains: Captain[]; /** First list over this connection. */ fresh: boolean };

/** What an open chat adds to the list entry. */
export type Detail = {
  /** The chat's own status line while it runs. */
  status: string;
  /** What one working member is doing. */
  member: string;
  /** When the earliest working member began, or 0. */
  began: number;
};

export function detailOf(chat: { live: Live; members: readonly Member[] }): Detail {
  const crew = chat.members.filter((m) => m.status === "working");
  const one = crew.find((m) => m.activity) ?? crew[0];
  const starts = crew.map((m) => m.started_at).filter((t) => t > 0);
  return {
    status: chat.live.running ? (chat.live.activity || chat.live.status || "").trim() : "",
    member: one ? (one.activity ? `${one.name}: ${one.activity}` : one.name) : "",
    began: starts.length ? Math.min(...starts) : 0,
  };
}

const sameDetail = (a: Detail | null | undefined, b: Detail | null | undefined) => (a?.status ?? "") === (b?.status ?? "") && (a?.member ?? "") === (b?.member ?? "") && (a?.began ?? 0) === (b?.began ?? 0);

export type Activity = {
  hostId: string;
  captain: Captain;
  phase: Phase;
  /** False while its host can't be reached; the rest is then the last known. */
  online: boolean;
  /** When this phase began, as far as this run of the app knows. */
  since: number;
  /** The user started this work from the phone. */
  mine: boolean;
  /** 0 to 1 while working. */
  progress: number;
  /** Known only for captains opened in this run. */
  plan: Plan | null;
  /** Known only while the captain's chat is open. */
  detail?: Detail | null;
};

export type Frame = {
  at: number;
  /** Every known captain. */
  captains: Activity[];
  /** What just happened, unfiltered. Each event is delivered once, across restarts too. */
  events: CaptainEvent[];
  settled: Settled[];
  /** Work started from the phone that just ended. */
  ended: { job: Job; outcome: Outcome }[];
  /** The events were caught up after a gap rather than seen live. */
  caughtUp: boolean;
  /** Hosts whose list arrived in this run. */
  listed?: string[];
  /** Every host of the pairing, when known. */
  hosts?: string[] | null;
};

export type Presence = {
  foreground: boolean;
  /** Captain whose chat is on screen. Only meaningful in the foreground. */
  viewing: string | null;
};

export interface Sink {
  /** Whether this sink wants the connection kept while the app is away. */
  wants?(): boolean;
  frame(f: Frame): void | Promise<void>;
  presence?(p: Presence): void;
  /** The user acted from the phone. */
  acted?(a: UserAction): void;
  /** Preferences or what the system allows changed. */
  refresh?(): void | Promise<void>;
  /** Deliver anything held back. Called before the app may be suspended. */
  flush?(): void | Promise<void>;
  /** The pairing ended. Remove whatever is shown. */
  reset?(): void | Promise<void>;
}

export type Disk = { read(): string | null; write(text: string): void; clear(): void };

export function memoryDisk(): Disk & { text: string | null } {
  const d = { text: null as string | null, read: () => d.text, write: (t: string) => void (d.text = t), clear: () => void (d.text = null) };
  return d;
}

const STOP_HUSH = 60000;
const SENT_FOR = 30 * 60000;

export class Pipeline {
  private memory: Memory;
  private disk: Disk;
  private now: () => number;
  private sinks = new Set<Sink>();
  private live = new Map<string, Activity>();
  private lists = new Map<string, Captain[]>();
  private online = new Set<string>();
  private plans = new Map<string, Plan | null>();
  private details = new Map<string, Detail>();
  private hosts: string[] | null = null;
  private jobs: Job[] = [];
  private stops = new Map<string, number>();
  private sent = new Map<string, { text: string; at: number }[]>();
  private here: Presence = { foreground: true, viewing: null };
  private busy = new Set<Promise<void>>();
  private closed = false;

  /** `owner` names the pairing. Memory of another pairing is ignored. */
  constructor(o: { owner: string; disk: Disk; now?: () => number }) {
    this.disk = o.disk;
    this.now = o.now ?? Date.now;
    let raw: string | null = null;
    try {
      raw = o.disk.read();
    } catch {}
    this.memory = parseMemory(raw, o.owner);
  }

  /** Adds a consumer. It gets the current state at once. Returns how to remove it. */
  attach(s: Sink): () => void {
    this.sinks.add(s);
    s.presence?.(this.here);
    if (this.live.size) this.run(() => s.frame(this.frame()));
    return () => void this.sinks.delete(s);
  }

  get presence() {
    return this.here;
  }
  get activity(): Activity[] {
    return [...this.live.values()];
  }
  get working(): readonly Job[] {
    return this.jobs;
  }
  wants() {
    return !this.closed && [...this.sinks].some((s) => s.wants?.() ?? false);
  }
  /** Whether anything is going on that is worth staying awake for. */
  active() {
    return this.jobs.length > 0 || [...this.live.values()].some((a) => a.online && a.phase === "working" && !a.captain.news?.muted);
  }

  setPresence(p: Partial<Presence>) {
    const next = { ...this.here, ...p };
    if (next.foreground === this.here.foreground && next.viewing === this.here.viewing) return;
    this.here = next;
    for (const s of this.sinks) this.run(() => s.presence?.(next));
  }

  act(a: UserAction) {
    if (this.closed) return;
    const now = this.now();
    if (a.kind === "stop") this.stops.set(a.captainId, now);
    else this.stops.delete(a.captainId);
    if (a.text) this.sent.set(a.captainId, [...(this.sent.get(a.captainId) ?? []), { text: a.text, at: now }].slice(-10));
    const had = this.jobs.find((j) => j.captainId === a.captainId);
    this.jobs = begin(this.jobs, a, now);
    for (const s of this.sinks) this.run(() => s.acted?.(a));
    this.publish({ ended: had && a.kind === "stop" ? [{ job: had, outcome: "stopped" }] : [] });
  }

  /** The open chat's plan, for progress. */
  plan(captainId: string, plan: Plan | null) {
    if (this.plans.get(captainId) === plan) return;
    this.plans.set(captainId, plan);
  }

  /** The open chat, or null when none is. Tells sinks when what they show moved. */
  chat(open: { captainId: string; plan: Plan | null; detail: Detail } | null) {
    if (this.closed) return;
    let moved = false;
    for (const id of this.details.keys()) {
      if (id === open?.captainId) continue;
      this.details.delete(id);
      moved = true;
    }
    if (open) {
      const held = this.plans.get(open.captainId);
      if (held !== open.plan) {
        this.plans.set(open.captainId, open.plan);
        if (JSON.stringify(held ?? null) !== JSON.stringify(open.plan)) moved = true;
      }
      if (!sameDetail(this.details.get(open.captainId), open.detail)) moved = true;
      this.details.set(open.captainId, open.detail);
    }
    if (moved && this.live.size) this.publish({});
  }

  /** Preferences changed. */
  refresh() {
    for (const s of this.sinks) this.run(() => s.refresh?.());
  }

  list({ hostId, captains, fresh }: HostList) {
    if (this.closed) return;
    const now = this.now();
    this.lists.set(hostId, captains);
    this.online.add(hostId);
    for (const [id, at] of this.stops) if (now - at > STOP_HUSH) this.stops.delete(id);
    // A captain two hosts list is followed on the one that had it first.
    const mine = captains.filter((c) => {
      const held = this.live.get(c.id);
      return !held || held.hostId === hostId || !this.online.has(held.hostId) || !this.lists.get(held.hostId)?.some((x) => x.id === c.id);
    });
    const d = detect(this.memory, hostId, mine, {
      now,
      mine: new Set(this.jobs.map((j) => j.captainId)),
      stopped: new Set(this.stops.keys()),
      sent: (id) => (this.sent.get(id) ?? []).filter((s) => now - s.at < SENT_FOR).map((s) => s.text),
    });
    this.memory = d.memory;
    // Saved before anyone is told, so a crash can't repeat an event.
    if (d.changed) {
      try {
        this.disk.write(JSON.stringify(this.memory));
      } catch {}
    }
    const ids = new Set(mine.map((c) => c.id));
    for (const [id, a] of this.live) if (a.hostId === hostId && !ids.has(id)) this.live.delete(id);
    for (const c of mine) {
      if (c.child_phase === "closed") {
        this.live.delete(c.id);
        continue;
      }
      const was = this.live.get(c.id);
      const phase = phaseOf(c);
      const same = was?.phase === phase;
      this.live.set(c.id, { hostId, captain: c, phase, online: true, since: same ? was.since : now, mine: false, progress: same ? was.progress : 0, plan: null });
    }
    this.publish({ events: d.events, settled: d.settled, caughtUp: fresh });
  }

  /** Which hosts are reachable now. Hosts missing from `known` were removed. */
  reach(online: Iterable<string>, known?: Iterable<string>) {
    const up = new Set(online);
    let moved = false;
    for (const id of this.online) if (!up.has(id)) moved = this.online.delete(id) || moved;
    if (known) {
      const all = new Set(known);
      this.hosts = [...all];
      for (const id of [...this.lists.keys()]) {
        if (all.has(id)) continue;
        this.lists.delete(id);
        for (const [c, a] of this.live) if (a.hostId === id) this.live.delete(c);
        moved = true;
      }
    }
    if (moved) this.publish({});
  }

  /** Lets time pass: ends settled jobs and moves progress. */
  tick() {
    if (this.jobs.length) this.publish({});
  }

  async flush() {
    for (const s of this.sinks) this.run(() => s.flush?.());
    while (this.busy.size) await Promise.all([...this.busy]);
  }

  /** Ends this pipeline. `forget` also erases what was seen. */
  async close(forget: boolean) {
    if (this.closed) return;
    this.closed = true;
    this.jobs = [];
    this.live.clear();
    if (forget) {
      this.memory = emptyMemory(this.memory.owner);
      try {
        this.disk.clear();
      } catch {}
      for (const s of this.sinks) this.run(() => s.reset?.());
    } else for (const s of this.sinks) this.run(() => s.flush?.());
    this.sinks.clear();
    await Promise.all([...this.busy]);
  }

  private frame(part: Partial<Frame> = {}): Frame {
    return { at: this.now(), captains: this.activity, events: [], settled: [], ended: [], caughtUp: false, listed: [...this.lists.keys()], hosts: this.hosts, ...part };
  }

  private publish(part: Partial<Frame>) {
    const now = this.now();
    const r = advance(this.jobs, (id) => {
      const a = this.live.get(id);
      return a && { hostId: a.hostId, phase: a.phase, online: this.online.has(a.hostId) };
    }, part.events ?? [], now);
    this.jobs = r.jobs;
    for (const [id, a] of this.live) {
      const job = this.jobs.find((j) => j.captainId === id);
      const plan = this.plans.get(id) ?? null;
      const progress = a.phase === "working" ? progressOf(now - (job?.since ?? a.since), plan, a.progress) : 0;
      this.live.set(id, { ...a, online: this.online.has(a.hostId), mine: !!job, plan, progress, detail: this.details.get(id) ?? null });
    }
    const f = this.frame({ ...part, ended: [...(part.ended ?? []), ...r.ended] });
    for (const s of this.sinks) this.run(() => s.frame(f));
  }

  /** One failing sink must not stop the others. */
  private run(fn: () => void | Promise<void>) {
    try {
      const p = fn();
      if (!p) return;
      const done: Promise<void> = p.catch(() => {}).finally(() => void this.busy.delete(done));
      this.busy.add(done);
    } catch {}
  }
}
