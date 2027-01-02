import type { Approval, Captain, CaptainUpdate, Choice, Cursor, Live, Member, Message, ModelSettings, Plan, Snapshot } from "../protocol/types.ts";

export const IDLE: Live = { running: false, status: "", text: "", tools: [] };

export type ChatState = {
  captain: Captain;
  messages: Message[];
  /** Messages paged in with captain.history. The host's `from` counts from after them. */
  paged: number;
  hasMore: boolean;
  cursor: Cursor;
  live: Live;
  members: Member[];
  plan: Plan | null;
  approvals: Approval[];
  choice: Choice | null;
  /** Missing when the host can't change the model. */
  model?: ModelSettings;
};

/**
 * reset=false keeps the first `from` messages and appends; reset=true replaces.
 * Returns null when `from` points past what we hold, which needs a fresh snapshot.
 */
function splice(prev: ChatState, incoming: Message[], from: number | undefined, reset: boolean): Pick<ChatState, "messages" | "paged"> | null {
  if (reset) return { messages: incoming, paged: 0 };
  const window = prev.messages.length - prev.paged;
  if (from === undefined) {
    // No index given: merge by id.
    const next = prev.messages.slice();
    for (const m of incoming) {
      const at = m.id ? next.findIndex((x) => x.id === m.id) : -1;
      if (at >= 0) next[at] = m;
      else next.push(m);
    }
    return { messages: next, paged: prev.paged };
  }
  if (from < 0 || from > window) return null;
  return { messages: prev.messages.slice(0, prev.paged + from).concat(incoming), paged: prev.paged };
}

export function applySnapshot(prev: ChatState | null, s: Snapshot): ChatState | null {
  const merged = !prev || s.reset ? { messages: s.messages, paged: 0 } : splice(prev, s.messages, s.from, false);
  if (!merged) return null;
  return {
    captain: s.captain,
    ...merged,
    hasMore: merged.paged > 0 && prev ? prev.hasMore : s.has_more,
    cursor: s.cursor,
    live: s.live,
    members: s.members,
    plan: s.plan,
    approvals: s.approvals,
    choice: s.choice,
    ...(s.model ? { model: s.model } : {}),
  };
}

export function applyUpdate(prev: ChatState, u: CaptainUpdate): ChatState | null {
  const next = { ...prev };
  if (u.messages) {
    const merged = splice(prev, u.messages, u.from, !!u.reset);
    if (!merged) return null;
    Object.assign(next, merged);
    if (u.reset && u.has_more !== undefined) next.hasMore = u.has_more;
  }
  if (u.captain) next.captain = u.captain;
  if (u.cursor !== undefined) next.cursor = u.cursor;
  if (u.members) next.members = u.members;
  if (u.plan !== undefined) next.plan = u.plan;
  if (u.approvals) next.approvals = u.approvals;
  if (u.choice !== undefined) next.choice = u.choice;
  if (u.model) next.model = u.model;
  else if (u.model === null) delete next.model;
  return next;
}

export function prependHistory(prev: ChatState, older: Message[], hasMore: boolean): ChatState {
  const held = new Set(prev.messages.map((m) => m.id));
  const fresh = older.filter((m) => !held.has(m.id));
  return { ...prev, messages: fresh.concat(prev.messages), paged: prev.paged + fresh.length, hasMore: hasMore && fresh.length > 0 };
}

export function upsertMember(list: Member[], m: Member): Member[] {
  const at = list.findIndex((x) => x.id === m.id);
  if (at < 0) return [...list, m];
  const next = list.slice();
  next[at] = m;
  return next;
}
