import { autoBody, isAutoAuthor, teammateRole, type TeamMember } from "./captain.ts";
import { callResults, planShown, readPlan, type FindingsRequest } from "./captain-cards.ts";
import { CHILD_START, splitChildReports } from "./captain-children.ts";
import { plainPreview } from "./captain-member.ts";
import type { PlanItem } from "./captain-progress.ts";
import type { FeedItem, MemberRun } from "./captain-timeline.ts";
import type { ChatMessage } from "./chat-types.ts";
import { parsedStamp } from "./relative-time.ts";

/** Team work grouped by the request that started it. */

export type StorySource = "user" | "routine" | "handoff" | "brief" | "auto" | "loose";

type EntryBase = { key: string; id: string; name: string; /** Feed key of its card in the chat. */ card: string };
export type StoryMember = EntryBase & { kind: "member"; role: string; run: MemberRun; /** Set when the transcript doesn't mention this member. */ outside?: { preview: string; status: TeamMember["status"] } };
export type StoryChild = EntryBase & { kind: "child"; task: string; summary: string };
export type StoryMacro = EntryBase & { kind: "macro" };
export type StoryEntry = StoryMember | StoryChild | StoryMacro;

export type Story = {
  key: string;
  source: StorySource;
  title: string;
  /** What was asked, in full. */
  asked: string;
  /** Feed key of the request in the chat. */
  card: string;
  /** Epoch ms, or 0 when unknown. */
  at: number;
  end: number;
  plan: PlanItem | null;
  entries: StoryEntry[];
};

export type LooseChild = { id: string; name: string; task: string; summary: string; at: number };

const TITLE_CHARS = 64;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const low = (v: string) => v.trim().toLowerCase();
const stamp = (v: string | undefined) => {
  const at = parsedStamp(v);
  return Number.isFinite(at) ? at : 0;
};

// ---------- Titles ----------

const LEAD_IN = /^(?:(?:hey|hi|hello|ok(?:ay)?|so|alright|well|also|and|now|btw|please|pls|kindly)\b[,!.\s]*)*(?:(?:can|could|would|will) (?:you|we)(?: please)?|i(?:'d| would) (?:like|love) (?:you )?to|i (?:want|need) (?:you )?to|i think (?:we|you) should|we (?:should|need to)|let'?s|go ahead and|help me(?: to)?|try to)\s+/i;
const POLITE = /^(?:(?:hey|hi|hello|ok(?:ay)?|so|alright|well|also|btw|please|pls)[,!.\s]+)+/i;
/** Replies that say nothing about the work. */
const VAGUE = /^(?:y(?:es|eah|ep|a)?|sure|ok(?:ay)?|k|go(?: ahead| for it| on)?|do (?:it|that|this|so)|please(?: do)?|proceed|continue|carry on|sounds good|looks good|lgtm|perfect|great|nice|thanks?(?: you)?|approved?|agreed|correct|right|exactly|fix (?:it|that|this|them)|try again|retry|build it|ship it|implement it|start)(?:[,!.\s]+(?:please|thanks?|thank you|go ahead|do it|do that|sounds good|continue|proceed))*[!.\s]*$/i;

const capital = (v: string) => (v ? v[0].toUpperCase() + v.slice(1) : v);

export function clipTitle(value: string, max = TITLE_CHARS): string {
  const flat = value.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** A short heading from a hand-written request. Empty when it says too little. */
export function requestTitle(source: string): string {
  const lines = source.slice(0, 2000).replace(/```[\s\S]*?(```|$)/g, "\n").split("\n");
  for (const raw of lines) {
    if (/^\s*>/.test(raw)) continue;
    let line = plainPreview(raw, 400).replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(line) || VAGUE.test(line)) continue;
    // A greeting alone on its line.
    if (/^(?:hey|hi|hello|good (?:morning|afternoon|evening))\b[^.!?]{0,20}[,!.]?$/i.test(line) && line.split(" ").length <= 3) continue;
    const stripped = line.replace(LEAD_IN, "").replace(POLITE, "");
    if (stripped.length >= 4) line = stripped;
    const sentence = /^(.{12,}?)(?:[.!?](?=\s|$)|:\s*$|:\s+(?=\S))/.exec(line)?.[1];
    if (sentence) line = sentence;
    line = line.replace(/[,\s]+(?:please|thanks|thank you)$/i, "").replace(/[\s.,;:!]+$/, "");
    if (VAGUE.test(line) || line.length < 3) continue;
    return clipTitle(capital(line));
  }
  return "";
}

function findingsTitle(request: FindingsRequest): string {
  return clipTitle(request.items.length === 1 ? `${request.action}: ${request.items[0].title}` : `${request.action} ${request.items.length} findings from ${request.source}`);
}

function namesTitle(entries: readonly StoryEntry[]): string {
  const names = [...new Set(entries.map((e) => e.name))];
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} more`;
}

// ---------- Grouping ----------

type Draft = Story & { goal: string; named: string; who: string };

const WOKE = /^(.+?) (?:has finished\.|failed before finishing: |ran out of steps before finishing\.|was stopped before finishing\.|finished the work you handed over: )/gm;
const MACRO_WOKE = /macro "([^"\n]+)"/i;
const CONTINUE = /^Please continue the plan "([\s\S]+)" from where it stopped\.$/;

const blankRun = (key: string, id: string, name: string, role: string): MemberRun => ({
  key, id, name, role, task: "", resumed: false, later: 0, started: false, startedAt: "", endedAt: "", report: null, asking: "", decisions: [], notes: [], fresh: false,
});

/**
 * Requests that put someone to work, oldest first. A member reused for another
 * request appears in both. Automatic follow-ups join the request they continue.
 * Work no request accounts for stands on its own.
 */
export function buildStories(
  messages: readonly ChatMessage[],
  items: readonly FeedItem[],
  members: readonly TeamMember[] = [],
  children: readonly LooseChild[] = [],
): Story[] {
  const drafts: Draft[] = [];
  const byRow = new Map<number, FeedItem[]>();
  const plans = new Map<string, PlanItem[]>();
  for (const item of items) {
    const here = byRow.get(item.row);
    if (here) here.push(item);
    else byRow.set(item.row, [item]);
    if (item.kind === "plan") plans.set(low(item.plan.title), [...(plans.get(low(item.plan.title)) ?? []), item]);
  }
  const results = plans.size ? callResults(messages) : null;
  const known = new Map(members.map((m) => [m.id, m]));

  const ownerOf = new Map<string, Draft>();
  const planOwner = new Map<string, Draft>();
  const byGoal = new Map<string, Draft>();
  const turns = new Map<string, Draft>();

  let current: Draft | null = null;
  /** The previous turn ended on a question. */
  let asked = false;
  const open = (key: string, source: StorySource, init: Partial<Draft> = {}): Draft => {
    const draft: Draft = { key, source, title: "", asked: "", card: "", at: 0, end: 0, plan: null, entries: [], goal: "", named: "", who: "", ...init };
    drafts.push(draft);
    return draft;
  };
  const loose = (entry: StoryEntry, at: number, asked = "") => open(`loose:${entry.key}`, "loose", { title: entry.name, asked, card: entry.card, at, entries: [entry] });

  /** Where work started in this turn goes. */
  const home = (entry: StoryEntry, goal = "", at = 0): Draft => {
    const g = low(goal);
    let draft = current;
    const earlier = g ? byGoal.get(g) : undefined;
    // The same goal under a later message carries on the earlier request.
    if (earlier && earlier !== draft && earlier.source !== "routine" && draft?.source !== "routine" && (!draft || (!draft.entries.length && !draft.plan))) {
      draft = current = earlier;
    }
    if (!draft) draft = current = open(`auto:${entry.key}`, "auto", { card: entry.card, at });
    if (draft.source === "loose") {
      draft.source = "auto";
      draft.title = "";
    }
    if (goal && !draft.goal) draft.goal = goal;
    if (g) byGoal.set(g, draft);
    draft.entries.push(entry);
    return draft;
  };

  const own = (draft: Draft, ...names: string[]) => {
    for (const name of names) if (name) ownerOf.set(name, draft);
  };

  const wokeBy = (body: string): Draft | undefined => {
    for (const report of splitChildReports(body).reports) {
      const hit = ownerOf.get(`c:${report.id}`);
      if (hit) return hit;
    }
    for (const match of body.matchAll(WOKE)) {
      const hit = ownerOf.get(`n:${low(match[1])}`);
      if (hit) return hit;
    }
    const macro = MACRO_WOKE.exec(body)?.[1];
    return macro ? ownerOf.get(`m:${low(macro)}`) : undefined;
  };

  const startTurn = (row: number, message: ChatMessage) => {
    const who = text(message.author_kind);
    const body = text(message.content);
    const item = byRow.get(row)?.find((i) => i.kind === "user" || i.kind === "note" || i.kind === "handoff" || i.kind === "brief");
    const at = stamp(item?.at || message.finishedAt);
    const answering = asked;
    asked = false;
    const turnAuto = isAutoAuthor(who);
    const inner = turnAuto ? autoBody(body) : body;
    const retry = turnAuto && body.startsWith("[Retry requested by the user.");
    const sig = `${who}|${inner}`;

    if (who === "wake") {
      current = wokeBy(inner) ?? (retry ? turns.get(sig) : undefined) ?? current;
      if (current) turns.set(sig, current);
      return;
    }
    if (retry) {
      const name = text(message.author_name);
      const before = turns.get(sig) ?? [...drafts].reverse().find((d) => d.who === who && d.named === name);
      if (before) {
        current = before;
        return;
      }
    }
    if (!turnAuto) {
      if (!item) return; // A picked answer or a repeated message.
      if (item.kind !== "user") return;
      const plan = CONTINUE.exec(item.text)?.[1];
      const resumed = plan ? [...(plans.get(low(plan)) ?? [])].reverse().map((p) => planOwner.get(p.key)).find(Boolean) : undefined;
      if (resumed) {
        current = resumed;
        return;
      }
      if (current && !item.request && !item.images.length && (answering || VAGUE.test(item.text.trim()))) return;
      current = open(item.key, "user", { asked: item.text, card: item.key, at, title: item.request ? findingsTitle(item.request) : "", who: "user" });
      return;
    }
    const source: StorySource = who === "routine" ? "routine" : who === CHILD_START ? "brief" : "handoff";
    const name = text(message.author_name) || (item && "name" in item ? item.name : "");
    const detail = item?.kind === "note" ? item.detail : (item?.text ?? inner);
    current = open(item?.key ?? `turn:${row}`, source, {
      asked: detail,
      card: item && item.kind !== "note" ? item.key : "",
      at,
      title: source === "routine" ? name || "Routine" : "",
      named: name,
      who,
    });
    turns.set(sig, current);
  };

  const place = (item: FeedItem) => {
    const at = stamp(item.at);
    if (current && !current.at && at && item.kind !== "user") current.at = at;
    switch (item.kind) {
      case "captain":
        asked = Boolean(item.ask);
        return;
      case "event":
        if (item.event.type === "handoff" && current) own(current, `n:${low(item.event.name)}`);
        return;
      case "plan": {
        const draft = current ?? (current = open(`auto:${item.key}`, "auto", { card: item.key, at }));
        if (!draft.plan) draft.plan = item;
        if (!draft.card) draft.card = item.key;
        planOwner.set(item.key, draft);
        return;
      }
      case "team":
        for (const run of item.runs) {
          const member = known.get(run.id);
          const entry: StoryMember = { kind: "member", key: run.key, id: run.id, name: run.name, role: run.role || member?.role || teammateRole(run.name).id, run, card: item.key };
          const when = stamp(run.startedAt) || stamp(run.endedAt) || at || stamp(member?.createdAt);
          let draft: Draft;
          if (run.task) draft = home(entry, run.goal, when);
          else {
            // No call started this: the user continued the member, or the call is gone.
            const before = run.id ? ownerOf.get(`i:${run.id}`) : undefined;
            if (before) {
              before.entries.push(entry);
              draft = before;
            } else draft = loose(entry, when);
          }
          if (!draft.at) draft.at = when;
          own(draft, run.id ? `i:${run.id}` : "", `n:${low(run.name)}`);
        }
        return;
      case "child": {
        const entry: StoryChild = { kind: "child", key: item.key, id: item.id, name: item.name, task: item.task, summary: item.summary, card: item.key };
        const draft = item.task ? home(entry, item.goal, at) : loose(entry, at);
        if (!draft.at) draft.at = at;
        if (item.id) own(draft, `c:${item.id}`);
        return;
      }
      case "macro": {
        if (item.what !== "run") return;
        const entry: StoryMacro = { kind: "macro", key: item.key, id: item.id, name: item.name, card: item.key };
        const called = messages[item.row]?.tool_calls?.some((call) => call.name === "run_macro");
        const draft = called ? home(entry, "", at) : loose(entry, at);
        own(draft, `m:${low(item.name)}`);
        return;
      }
    }
  };

  /** A later turn that updates an earlier plan carries on that plan's request. */
  const adopt = (from: number) => {
    if (!results || !current || current.entries.length || current.plan) return;
    for (let i = from + 1; i < messages.length && messages[i].role !== "user"; i++) {
      for (const call of messages[i].tool_calls ?? []) {
        if (call.name !== "set_plan" || !planShown(results.get(call)?.content)) continue;
        const plan = readPlan(call.arguments);
        const item = plan && [...(plans.get(low(plan.title)) ?? [])].reverse().find((p) => p.row <= i);
        if (!item) continue;
        const owner = item.row < from ? planOwner.get(item.key) : undefined;
        if (owner) current = owner;
        return;
      }
    }
  };

  const end = Math.max(messages.length - 1, ...items.slice(-3).map((i) => i.row));
  for (let row = 0; row <= end; row++) {
    const message = messages[row];
    if (message?.role === "user") {
      startTurn(row, message);
      adopt(row);
    }
    for (const item of byRow.get(row) ?? []) place(item);
  }

  for (const member of members) {
    if (ownerOf.has(`i:${member.id}`)) continue;
    const key = `out:${member.id}`;
    loose({ kind: "member", key, id: member.id, name: member.name, role: member.role, run: blankRun(key, member.id, member.name, member.role), card: "", outside: { preview: member.status === "working" ? "" : member.preview, status: member.status } }, stamp(member.createdAt) || stamp(member.updatedAt));
  }
  for (const child of children) {
    if (ownerOf.has(`c:${child.id}`)) continue;
    loose({ kind: "child", key: `kid:${child.id}`, id: child.id, name: child.name, task: child.task, summary: child.summary, card: "" }, child.at, child.task);
  }

  const kept = drafts.filter((d) => d.entries.length || d.plan);
  const out = kept.map((d): Story => {
    let start = 0;
    let stop = 0;
    for (const entry of d.entries) {
      if (entry.kind !== "member") continue;
      const a = stamp(entry.run.startedAt) || stamp(entry.run.endedAt);
      const b = stamp(entry.run.endedAt);
      if (a && (!start || a < start)) start = a;
      if (b > stop) stop = b;
    }
    let title = d.title;
    if (d.source !== "loose") {
      title = d.plan?.plan.title || d.goal || d.title || requestTitle(d.asked) || namesTitle(d.entries);
      if (d.source === "handoff" && !d.plan && !d.goal && d.named && title === namesTitle(d.entries)) title = `Handoff from ${d.named}`;
    }
    return { key: d.key, source: d.source, title, asked: d.asked, card: d.card || d.entries.find((e) => e.card)?.card || "", at: start || d.at, end: stop, plan: d.plan, entries: d.entries };
  });

  // Transcript order holds. Work from outside it slots in by time.
  const inside = out.filter((s) => !isOutside(s));
  const outside = out.filter(isOutside).sort((a, b) => a.at - b.at);
  const merged: Story[] = [];
  let o = 0;
  for (const story of inside) {
    while (o < outside.length && story.at && outside[o].at <= story.at) merged.push(outside[o++]);
    merged.push(story);
  }
  return merged.concat(outside.slice(o));
}

const isOutside = (s: Story) => s.source === "loose" && !s.card;

/** While only the end of a transcript is loaded, work it doesn't mention is most likely further up. */
export function withoutOutside(stories: Story[]): Story[] {
  return stories.filter((s) => !isOutside(s));
}
