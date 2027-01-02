// Layout and state of the captain feed. Mirrors src/lib/captain-feed.ts,
// captain-member.ts, and TeamCard.tsx on the desktop.
import type { Approval, Captain, Choice, FeedItem, Member, Message, Plan, PlanStep, Run, StepState } from "../protocol/types.ts";
import { sameDay } from "./format.ts";
import type { DocIndex } from "./docs.ts";
import { cutMarked, isMarked, markedPlain, plain, unmarked } from "./markdown.ts";

const BREAK_MS = 30 * 60_000;
/** A member just assigned may not be listed as live yet. */
export const GRACE_MS = 20_000;

export type Slot = { m: Message; mark: number; prev: boolean; next: boolean };
export type Layout = {
  slots: Slot[];
  /** Steps of the running turn, drawn inside the status line. */
  trailing: Message | null;
  replies: string[];
  /** Approval id → id of the message whose card holds it. */
  housed: Map<string, string>;
  /** Message id that holds the open choice. */
  asking: string;
};

export const isFeed = (messages: readonly Message[]) => messages.some((m) => m.feed);
const isOpen = (r: Run) => !!r.id && !r.outcome && !r.later;

function speaker(m: Message): string {
  const f = m.feed;
  if (f?.kind === "user") return readRequest(m.text) ? "" : "user";
  return f?.kind === "captain" ? "captain" : "";
}

export function layout(messages: readonly Message[], o: { busy: boolean; approvals: readonly Approval[]; choice: Choice | null }): Layout {
  let list = messages;
  let trailing: Message | null = null;
  const tail = list[list.length - 1];
  const replies = tail?.suggestions ?? [];
  if (o.busy && tail?.feed?.kind === "steps" && tail.feed.trailing) {
    trailing = tail;
    list = list.slice(0, -1);
  }
  let last = 0;
  const slots = list.map((m): Slot => {
    if (!m.at || m.feed?.untimed) return { m, mark: 0, prev: false, next: false };
    const marked = !last || m.at - last >= BREAK_MS || !sameDay(last, m.at);
    last = m.at;
    return { m, mark: marked ? m.at : 0, prev: false, next: false };
  });
  for (let i = 1; i < slots.length; i++) {
    const who = speaker(slots[i].m);
    if (slots[i].mark || !who || who !== speaker(slots[i - 1].m)) continue;
    slots[i].prev = true;
    slots[i - 1].next = true;
  }

  const housed = new Map<string, string>();
  let asking = "";
  for (const m of list) {
    const f = m.feed;
    if (f?.kind === "team") {
      for (const r of f.runs) if (isOpen(r)) for (const a of o.approvals) if (a.member_id === r.id) housed.set(a.id, m.id);
    } else if (f?.kind === "macro" && f.approval_id && o.approvals.some((a) => a.id === f.approval_id)) housed.set(f.approval_id, m.id);
    else if (f?.kind === "captain" && f.ask && o.choice && f.ask.id === o.choice.id) asking = m.id;
  }
  return { slots, trailing, replies: o.busy ? [] : replies, housed, asking };
}

// ---------- Members ----------

export type RunState = "queued" | "working" | "waiting" | "done" | "stopped" | "failed" | "lost";
export type RunNow = { state: RunState; live?: Member; approvals: Approval[] };

export const runActive = (s: RunState) => s === "queued" || s === "working" || s === "waiting";

export function runNow(run: Run, members: ReadonlyMap<string, Member>, approvals: readonly Approval[], busy: boolean, mountedAt: number, now = Date.now()): RunNow {
  const open = isOpen(run);
  const waits = open ? approvals.filter((a) => a.member_id === run.id) : [];
  const m = open ? members.get(run.id) : undefined;
  const live = m && (m.status === "working" || m.status === "queued") ? m : undefined;
  const at = (state: RunState): RunNow => ({ state, live, approvals: waits });
  if (waits.length) return at("waiting");
  if (live) return at(live.status === "queued" ? "queued" : "working");
  if (run.outcome) return at(run.outcome);
  if (run.later) return at("lost");
  if (!run.id) return at(busy ? "working" : "lost");
  // The member list can be ahead of the transcript.
  if (m && m.ended_at && m.ended_at >= run.started_at && (m.status === "done" || m.status === "failed" || m.status === "stopped")) return at(m.status);
  return at(now - (run.started_at || mountedAt) < GRACE_MS || (!run.started && busy) ? "working" : "lost");
}

export function runActivity(run: Run, now: RunNow): string {
  if (now.state === "queued") return "Waiting for a free slot";
  if (!now.live) return run.started ? "Thinking" : "Starting";
  const raw = now.live.activity.trim();
  if (!raw || raw === "Starting" || /^working\.?$/i.test(raw)) return "Thinking";
  const said = /^Running (.+)$/s.exec(raw)?.[1];
  return said && said !== "a command" ? said : raw;
}

export function teamFacts(states: readonly RunState[]) {
  const n = (s: RunState) => states.filter((x) => x === s).length;
  const facts = [n("working") ? `${n("working")} working` : "", n("queued") ? `${n("queued")} queued` : "", n("waiting") ? `${n("waiting")} waiting` : ""].filter(Boolean).join(" · ");
  return { facts, finished: states.filter((s) => !runActive(s)).length };
}

const LEAD = 260;
const preview = (t: string, max: number) => {
  const p = plain(t);
  return p.length > max ? `${p.slice(0, max).replace(/\s+\S*$/, "")}…` : p;
};

/** The opening of a report, and whether there is more. With `docs`, a flattened lead keeps its links marked. */
export function reportLead(report: string, docs: DocIndex | null = null): { lead: string; more: boolean; marked?: boolean } {
  const out = leadOf(report);
  if (!docs || !out.more) return out;
  if (report.includes(out.lead)) {
    // A flattened lead can still read like the source, minus the markup at its ends.
    const body = report.trim();
    const block = body.split(/\n\s*\n/).map((b) => b.trim()).find((b) => !/^#{1,6}\s[^\n]*$/.test(b) && !/^\*\*[^*\n]{1,40}\*\*:?$/.test(b)) ?? body;
    const listed = /^(\s*([-*+]|\d+\.)\s|```|\||>)/.test(block);
    const kept = block.replace(/^#{1,6}\s[^\n]*\n/, "").trim();
    if (!listed && kept.length <= LEAD) return out;
  }
  return linkedLead(report, docs) ?? out;
}

function linkedLead(report: string, docs: DocIndex): { lead: string; more: boolean; marked: boolean } | null {
  const body = report.trim();
  const blocks = body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const block = blocks.find((b) => !/^#{1,6}\s[^\n]*$/.test(b) && !/^\*\*[^*\n]{1,40}\*\*:?$/.test(b)) ?? blocks[0] ?? body;
  const listed = /^(\s*([-*+]|\d+\.)\s|```|\||>)/.test(block);
  let lead = markedPlain(listed ? block : block.replace(/^#{1,6}\s[^\n]*\n/, "").trim(), docs);
  const p = unmarked(lead);
  if (p.length > LEAD) {
    const sentence = /^(.{60,}?[.!?])\s/.exec(p)?.[1];
    if (sentence && sentence.length <= LEAD) lead = cutMarked(lead, sentence.length);
    else {
      const cut = p.slice(0, LEAD).replace(/\s+\S*$/, "");
      lead = `${cutMarked(lead, cut.length).trimEnd()}…`;
    }
  }
  return isMarked(lead) ? { lead, more: true, marked: true } : null;
}

function leadOf(report: string): { lead: string; more: boolean } {
  const body = report.trim();
  if (body.length <= 320 && body.split("\n").length <= 4) return { lead: body, more: false };
  const blocks = body.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const block = blocks.find((b) => !/^#{1,6}\s[^\n]*$/.test(b) && !/^\*\*[^*\n]{1,40}\*\*:?$/.test(b)) ?? blocks[0] ?? body;
  let lead = /^(\s*([-*+]|\d+\.)\s|```|\||>)/.test(block) ? preview(block, LEAD * 2) : block.replace(/^#{1,6}\s[^\n]*\n/, "").trim();
  if (lead.length > LEAD) {
    const p = plain(lead);
    const sentence = /^(.{60,}?[.!?])\s/.exec(p)?.[1];
    lead = sentence && sentence.length <= LEAD ? sentence : `${p.slice(0, LEAD).replace(/\s+\S*$/, "")}…`;
  }
  return { lead, more: true };
}

export function shortSpan(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const min = Math.floor(total / 60);
  if (min < 60) return total % 60 ? `${min}m ${total % 60}s` : `${min}m`;
  return min % 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${Math.floor(min / 60)}h`;
}

// ---------- Plans ----------

export const stepState = (s: PlanStep, moving: boolean): StepState => s.state ?? (s.status === "active" ? (moving ? "working" : "paused") : s.status);
export const STEP_NOTE: Partial<Record<StepState, string>> = { queued: "Queued", waiting: "Needs your approval", checking: "Checking the result", failed: "Failed", stopped: "Stopped" };
export const planFinished = (p: Plan) => p.steps.every((s) => s.status === "done" || s.status === "skipped");
export const continuePlanText = (p: Plan) => `Please continue the plan "${p.title}" from where it stopped.`;

/** The latest run of each member. */
export function latestRuns(messages: readonly Message[]): Map<string, Run> {
  const out = new Map<string, Run>();
  for (const m of messages) if (m.feed?.kind === "team") for (const r of m.feed.runs) if (r.id) out.set(r.id, r);
  return out;
}

// ---------- Findings requests ----------

export type Request = { action: string; source: string; from: string; items: { title: string; path: string }[] };
const requests = new Map<string, Request | null>();

export function readRequest(raw: string): Request | null {
  if (!raw.includes(' from "')) return null;
  let r = requests.get(raw);
  if (r === undefined) {
    if (requests.size > 100) requests.clear();
    requests.set(raw, (r = parseRequest(raw)));
  }
  return r;
}

function parseRequest(raw: string): Request | null {
  const [first, ...lines] = raw.trim().replace(/\r\n?/g, "\n").split("\n");
  const head = /^([^\n]+?) (this|these) from "([^\n]+)"(?: \((.+)\))?:$/.exec(first);
  if (!head || !lines[0]?.startsWith("- ")) return null;
  const [, action, which, source, from = ""] = head;
  if (action.length > 40 || action.split(/\s+/).length > 5 || /[.!?:;,"]/.test(action)) return null;
  const entries: string[] = [];
  for (const line of lines) {
    if (!line.trim()) return null;
    if (line.startsWith("- ")) entries.push(line.slice(2));
    else entries[entries.length - 1] += `\n${line}`;
  }
  if (entries.length > 20 || (which === "this") !== (entries.length === 1)) return null;
  const items = entries.map((e) => {
    const m = /^([\s\S]+) \(([^()\s]*(?:\/|\.[a-z0-9]{1,8}(?::\d+)*)[^()\s]*)\)$/i.exec(e);
    return m && !m[2].includes("://") ? { title: m[1], path: m[2] } : { title: e, path: "" };
  });
  return { action, source, from, items };
}

// ---------- Others ----------

export type ChildState = "starting" | "working" | "needs_you" | "waiting" | "paused" | "done" | "closed" | "deleted";
export const CHILD_WORD: Record<ChildState, string> = { starting: "Starting", working: "Working", needs_you: "Needs you", waiting: "Waiting", paused: "Paused", done: "Done", closed: "Closed", deleted: "Deleted" };

export function childState(f: Extract<FeedItem, { kind: "child" }>, c?: Captain): ChildState {
  const phase = c?.child_phase || f.phase;
  if (phase === "closed") return "closed";
  if (c?.status === "needs_you") return "needs_you";
  if (c?.status === "working") return "working";
  if (phase === "paused" || phase === "done") return phase;
  if (phase === "active") return "waiting";
  if (!f.id) return f.summary ? "done" : "starting";
  return "deleted";
}

export const MACRO_WORD: Record<string, string> = { waiting: "Needs approval", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted", declined: "Declined", pending: "Proposed", created: "Created", dismissed: "Dismissed" };

/** Box for a picture that fits `max` wide and `tall` high without upscaling much. */
export function fitImage(w: number, h: number, max: number, tall: number): { width: number; height: number } {
  if (!w || !h) return { width: max, height: Math.round(max * 0.625) };
  // Very tall or wide pictures are cropped in the chat and shown whole when opened.
  const ratio = Math.min(3, Math.max(0.6, w / h));
  let width = Math.min(max, Math.max(w, 160));
  let height = width / ratio;
  if (height > tall) {
    height = tall;
    width = height * ratio;
  }
  return { width: Math.round(width), height: Math.round(height) };
}
