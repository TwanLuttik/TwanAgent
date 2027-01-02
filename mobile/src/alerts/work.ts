// Work the user started from this phone, and how long to keep running for it. Pure.
import type { Plan } from "../protocol/types.ts";
import type { CaptainEvent, Phase } from "./events.ts";

/** What the user did from this phone. */
export type UserAction = { kind: "send" | "answer" | "approve" | "routine" | "stop"; hostId: string; captainId: string; text?: string };

export type Job = {
  hostId: string;
  captainId: string;
  since: number;
  /** Whether the captain has been seen working since. */
  seen: boolean;
  /** When it last looked settled. */
  idleAt: number;
  /** When its host was last reachable. */
  heardAt: number;
};

/** Time for the host to show that work began. */
export const START_GRACE = 20000;
/** A pause between a member ending and the captain picking up. */
export const SETTLE = 5000;
/** Give up following work on a host that stays away. */
export const LOST = 120000;
/** Longest one piece of work is followed. */
export const LONGEST = 60 * 60000;

export type Outcome = "done" | "asking" | "failed" | "stopped" | "lost";

export function begin(jobs: readonly Job[], a: UserAction, now: number): Job[] {
  const rest = jobs.filter((j) => j.captainId !== a.captainId);
  if (a.kind === "stop") return rest;
  return [...rest, { hostId: a.hostId, captainId: a.captainId, since: now, seen: false, idleAt: 0, heardAt: now }];
}

export type Look = { hostId: string; phase: Phase; online: boolean };

/** Advances every job. Jobs that ended are returned in `ended`. */
export function advance(jobs: readonly Job[], look: (captainId: string) => Look | undefined, events: readonly CaptainEvent[], now: number): { jobs: Job[]; ended: { job: Job; outcome: Outcome }[] } {
  const kept: Job[] = [];
  const ended: { job: Job; outcome: Outcome }[] = [];
  for (const j of jobs) {
    const e = events.find((x) => x.captainId === j.captainId);
    const l = look(j.captainId);
    const end = (outcome: Outcome) => void ended.push({ job: j, outcome });
    if (e) {
      end(e.category === "attention" ? "asking" : e.category === "failures" ? "failed" : "done");
      continue;
    }
    if (now - j.since > LONGEST) {
      end("lost");
      continue;
    }
    if (!l || !l.online) {
      if (now - j.heardAt > LOST) end("lost");
      else kept.push(j);
      continue;
    }
    const next = { ...j, hostId: l.hostId, heardAt: now };
    if (l.phase === "working") {
      kept.push({ ...next, seen: true, idleAt: 0 });
      continue;
    }
    const idleAt = j.idleAt || now;
    // An ask still standing right after answering is the old one.
    const over = j.seen ? now - idleAt >= SETTLE : now - j.since >= START_GRACE;
    if (over) end(l.phase === "asking" ? "asking" : l.phase === "error" ? "failed" : "done");
    else kept.push({ ...next, idleAt });
  }
  return { jobs: kept, ended };
}

/**
 * Progress for the system's bar, 0 to 1. A plan gives real steps; without one it
 * eases toward the end and never claims to be done. It never moves backwards.
 */
export function progressOf(elapsed: number, plan: Plan | null | undefined, floor = 0): number {
  const drift = 0.9 * (1 - Math.exp(-Math.max(0, elapsed) / 240000));
  let p = drift;
  const steps = plan?.steps.filter((s) => s.status !== "skipped") ?? [];
  if (steps.length) {
    const done = steps.filter((s) => s.status === "done").length;
    // Creep inside the current step so the bar keeps moving.
    p = Math.min(0.97, (done + drift * 0.9) / steps.length);
  }
  return Math.max(floor, Math.round(p * 1000) / 1000);
}

export type Watch = { title: string; subtitle: string; progress: number };

export function watchFor(items: { name: string; status: string; progress: number }[]): Watch | null {
  if (!items.length) return null;
  const progress = items.reduce((s, i) => s + i.progress, 0) / items.length;
  if (items.length === 1) return { title: `${items[0].name || "Captain"} is working`, subtitle: items[0].status || "Working", progress };
  return { title: `${items.length} captains are working`, subtitle: items.map((i) => i.name).join(", "), progress };
}
