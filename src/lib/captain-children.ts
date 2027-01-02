import { captainWorking, loudestBadge, type CaptainBadge, type CaptainOverview, type ChildLink, type ChildPhase, type StoredCaptain } from "./captain-settings.ts";
import type { ConversationSummary } from "./tauri.ts";

/** Mirrors `captain_runtime/children.rs`. */
export const CHILD_TOOL = "create_child_captain";
export const FINISH_TOOL = "finish_job";
export const CHILD_START = "child_start";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

// ---------- Transcript ----------

/** The child a successful `create_child_captain` call started. */
export function startedChild(result: string | undefined): { id: string; name: string } | null {
  const match = /^Started child captain ([\s\S]+?)\.\s*\nChild id:\s*(\S+)$/.exec(text(result));
  return match ? { name: match[1].trim(), id: match[2] } : null;
}

/** The job in a child's first message, without the instruction for the model. */
export function childBrief(content: string): { parent: string; task: string } {
  const raw = text(content).replace(/\r\n?/g, "\n");
  if (!raw.startsWith("[")) return { parent: "", task: raw };
  const cut = raw.indexOf("]");
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const parent = /^\[Child captain started by ([\s\S]+?), not a new message/.exec(head)?.[1] ?? /This reruns the job ([\s\S]+?) started you with/.exec(head)?.[1] ?? "";
  return { parent: parent.trim(), task: cut < 0 ? "" : raw.slice(cut + 1).trim() };
}

export type ChildReport = { id: string; name: string; summary: string };

const REPORT = /^(.+?) finished as your child captain \(([^\s()]+)\):[ \t]?/gm;
/** Other follow-ups the runtime joins into the same body. */
const OTHER = /^(?:.+? finished the work you handed over: |.+? (?:has finished\.|failed before finishing: |ran out of steps before finishing\.|was stopped before finishing\.))/gm;

/** Where each follow-up of a joined wake body starts. */
function followupStarts(body: string): { at: number; report?: { id: string; name: string; from: number } }[] {
  const starts: { at: number; report?: { id: string; name: string; from: number } }[] = [];
  const opens = (at: number) => at === 0 || body.slice(Math.max(0, at - 2), at) === "\n\n";
  for (const match of body.matchAll(REPORT)) {
    if (opens(match.index)) starts.push({ at: match.index, report: { name: match[1].trim(), id: match[2], from: match.index + match[0].length } });
  }
  if (!starts.length) return [];
  for (const match of body.matchAll(OTHER)) {
    if (opens(match.index) && !starts.some((row) => row.at === match.index)) starts.push({ at: match.index });
  }
  return starts.sort((a, b) => a.at - b.at);
}

/** Splits the child reports out of a wake body. `rest` is whatever else that body held. */
export function splitChildReports(source: string): { reports: ChildReport[]; rest: string } {
  const body = source.replace(/\r\n?/g, "\n").trim();
  const starts = followupStarts(body);
  if (!starts.length) return { reports: [], rest: source };
  const reports: ChildReport[] = [];
  const rest: string[] = [];
  if (starts[0].at > 0) rest.push(body.slice(0, starts[0].at).trim());
  starts.forEach((start, i) => {
    const end = starts[i + 1]?.at ?? body.length;
    if (start.report) reports.push({ id: start.report.id, name: start.report.name, summary: body.slice(start.report.from, end).trim() });
    else rest.push(body.slice(start.at, end).trim());
  });
  return { reports, rest: rest.filter(Boolean).join("\n\n") };
}

/** Text the runtime wrote about a child captain. */
export function isChildInternalText(line: string): boolean {
  const flat = line.trim();
  return /^\[Child captain started\b/i.test(flat) || /^Started child captain [^\n]*\.\s+Child id:/i.test(flat) || /\bfinished as your child captain \([^\s()]+\)/i.test(flat);
}

// ---------- State ----------

export type ChildStatus = "working" | "needs you" | "waiting" | "paused" | "done" | "closed";

export const CHILD_STATUS_LABEL: Record<ChildStatus, string> = {
  working: "Working",
  "needs you": "Needs you",
  waiting: "Waiting",
  paused: "Paused",
  done: "Done",
  closed: "Closed",
};

export function childStatus(view: CaptainOverview, row: StoredCaptain, live: { running?: boolean; asking?: boolean } = {}): ChildStatus {
  const phase = row.child?.phase ?? "active";
  if (phase === "closed") return "closed";
  if (live.asking || row.needs_you || view.approvals.some((item) => item.captain_id === row.id)) return "needs you";
  if (live.running || captainWorking(view, row.id)) return "working";
  if (phase === "active") return "waiting";
  return phase;
}

/** Closing now would throw work away. A paused job can still hold scheduled follow-ups. */
export function closeNeedsConfirm(status: ChildStatus): boolean {
  return status !== "done" && status !== "closed";
}

export function closePrompt(name: string, status: ChildStatus): { text: string; action: string } {
  const after = "and hides it from the sidebar. You can reopen it later.";
  if (status === "paused") return { text: `${name} is paused. Closing drops any follow-ups it has scheduled ${after}`, action: "Close" };
  if (status === "waiting") return { text: `${name} is waiting to continue. Closing drops its queued and scheduled follow-ups ${after}`, action: "Stop and close" };
  return { text: `This stops ${name} and its team ${after}`, action: "Stop and close" };
}

/** Whether this captain is a closed child, read from the overview alone. */
export function childClosed(view: Pick<CaptainOverview, "captains">, id: string): boolean {
  return view.captains.find((row) => row.id === id)?.child?.phase === "closed";
}

export function reopenedPhase(link: ChildLink): ChildPhase {
  return link.summary ? "done" : "paused";
}

/** Every child of one captain, closed ones included, oldest first. */
export function childrenOf(view: Pick<CaptainOverview, "captains">, parentId: string): StoredCaptain[] {
  if (!parentId) return [];
  return view.captains.filter((row) => row.child?.parent_captain_id === parentId).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
}

// ---------- Card ----------

export type ChildCardView = {
  id: string;
  name: string;
  /** `starting` before the call returns, `deleted` once the captain is gone. */
  status: ChildStatus | "starting" | "deleted";
  summary: string;
  record: StoredCaptain | undefined;
};

/**
 * What a child's card in the parent's chat shows. `settled` is false while the
 * overview may not have caught up with a child that was just started.
 */
export function childCardView(
  item: { id: string; name: string; summary: string },
  view: CaptainOverview,
  options: { settled?: boolean; running?: boolean; asking?: boolean } = {},
): ChildCardView {
  const record = item.id ? view.captains.find((row) => row.id === item.id) : undefined;
  if (record) {
    return { id: item.id, name: record.name || item.name, status: childStatus(view, record, options), summary: record.child?.summary || item.summary, record };
  }
  const gone = Boolean(item.id) && Boolean(view.loaded) && options.settled !== false;
  const status = gone ? "deleted" : item.summary ? "done" : "starting";
  return { id: item.id, name: item.name, status, summary: item.summary, record: undefined };
}

// ---------- Sidebar ----------

export type CaptainFamily<T> = { captain: T; children: T[]; closed: T[] };

/** Open children under their parent, closed ones aside. A child without a listed parent stands alone. */
export function nestCaptains<T extends { id: string }>(rows: readonly T[], view: Pick<CaptainOverview, "captains">): CaptainFamily<T>[] {
  const links = new Map<string, StoredCaptain>();
  for (const row of view.captains) if (row.child) links.set(row.id, row);
  if (!links.size) return rows.map((captain) => ({ captain, children: [], closed: [] }));
  const listed = new Set(rows.map((row) => row.id));
  const families = new Map<string, CaptainFamily<T>>();
  const nested: { row: T; parent: string; record: StoredCaptain }[] = [];
  for (const row of rows) {
    const record = links.get(row.id);
    const parent = record?.child?.parent_captain_id ?? "";
    if (record && listed.has(parent) && !links.has(parent)) nested.push({ row, parent, record });
    else families.set(row.id, { captain: row, children: [], closed: [] });
  }
  nested.sort((a, b) => (a.record.created_at || 0) - (b.record.created_at || 0));
  for (const { row, parent, record } of nested) {
    const family = families.get(parent)!;
    (record.child!.phase === "closed" ? family.closed : family.children).push(row);
  }
  return [...families.values()];
}

/** One entry per family, carrying the loudest badge of the parent and its open children. */
export function railCaptains<T extends { id: string }>(rows: readonly T[], view: Pick<CaptainOverview, "captains">, badgeOf: (id: string) => CaptainBadge): (T & { badge: CaptainBadge; family: string[] })[] {
  return nestCaptains(rows, view).map(({ captain, children, closed }) => ({
    ...captain,
    badge: loudestBadge([captain, ...children].map((row) => badgeOf(row.id))),
    family: [...children, ...closed].map((row) => row.id),
  }));
}

// ---------- Rows ----------

/** The list row of a child, from its stored conversation or from its record. */
export function childRow(record: StoredCaptain, stored?: (Partial<ConversationSummary> & Record<string, unknown>) | null): ConversationSummary {
  const at = new Date(record.created_at > 0 ? record.created_at : Date.now()).toISOString();
  const fallback: ConversationSummary = {
    id: record.id,
    title: record.name,
    kind: "captain",
    created_at: at,
    updated_at: at,
    model: record.last_model || record.settings?.model || null,
    effort: record.last_effort || null,
    permission: record.last_permission || null,
  };
  if (!stored || (stored.id && stored.id !== record.id)) return fallback;
  const { messages: _messages, context_usage: _usage, compaction: _compaction, parent_id: _parent, ...kept } = stored;
  return {
    ...fallback,
    ...(kept as Partial<ConversationSummary>),
    id: record.id,
    title: text(stored.title) || record.name,
    kind: "captain",
    created_at: stored.created_at || at,
    updated_at: stored.updated_at || stored.created_at || at,
    model: stored.model || fallback.model,
    effort: stored.effort || fallback.effort,
    permission: stored.permission || fallback.permission,
  };
}

/** Children whose conversation row is missing from the lists. */
export function missingChildren(view: Pick<CaptainOverview, "captains">, listed: (row: StoredCaptain) => boolean): StoredCaptain[] {
  return view.captains.filter((row) => (row.child || row.phone?.made) && row.home && !leaving.has(row.id) && !listed(row));
}

/** Captains being deleted in this window. Their rows must not come back. */
const leaving = new Set<string>();

export function holdChildRows(ids: readonly string[]): () => void {
  for (const id of ids) leaving.add(id);
  return () => {
    for (const id of ids) leaving.delete(id);
  };
}

export function childRowHeld(id: string): boolean {
  return leaving.has(id);
}

// ---------- Deletion ----------

export type RemovalStep = {
  id: string;
  /** Its team members, removed before it. */
  team: string[];
};

/** Each child with its team, then the captain with its own. */
export function familyRemoval(id: string, children: readonly string[], teamOf: (captainId: string) => readonly string[]): RemovalStep[] {
  const order = [...new Set(children.filter((kid) => kid && kid !== id)), id];
  return order.map((captain) => ({ id: captain, team: teamOf(captain).filter((member) => member !== captain) }));
}

const FRESH_WAIT_MS = 5000;

/**
 * The children to delete with a captain, from a fresh read of the overview.
 * A read that fails or stalls leaves what was known.
 */
export async function freshChildren(
  id: string,
  source: { view: () => CaptainOverview; refresh: () => Promise<unknown>; stop: () => Promise<unknown>; waitMs?: number },
): Promise<StoredCaptain[]> {
  const refresh = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([source.refresh(), new Promise((done) => (timer = setTimeout(done, source.waitMs ?? FRESH_WAIT_MS)))]);
    } catch {
      // The known list stands.
    } finally {
      clearTimeout(timer);
    }
  };
  // A working parent could start another child meanwhile.
  if (captainWorking(source.view(), id)) await source.stop().catch(() => undefined);
  await refresh();
  return childrenOf(source.view(), id);
}

export type RemovalCalls = {
  stop: (id: string) => Promise<unknown>;
  /** Removes a server captain with its whole family. False when it is local. */
  removeRemote: (id: string) => Promise<boolean>;
  /** Deletes one stored conversation. False when that failed. */
  removeChat: (id: string) => Promise<boolean>;
  /** Drops a conversation the server already removed from this window. */
  forgetChat: (id: string) => Promise<unknown>;
  removeRecord: (id: string) => Promise<unknown>;
};

/**
 * Stops and removes a family in order. The server cascades from the parent,
 * so after a remote removal only this window's rows are left to drop.
 */
export async function removeFamily(steps: readonly RemovalStep[], calls: RemovalCalls, options: { remote: boolean }): Promise<boolean> {
  const top = steps[steps.length - 1];
  if (!top) return true;
  const stop = (id: string) => calls.stop(id).catch(() => undefined);
  if (options.remote) {
    await Promise.all(steps.map((step) => stop(step.id)));
    if (await calls.removeRemote(top.id)) {
      for (const step of steps) {
        for (const member of step.team) await calls.forgetChat(member);
        await calls.forgetChat(step.id);
      }
      return true;
    }
  } else if (steps.length > 1) {
    // A working parent could start another child meanwhile.
    await stop(top.id);
  }
  for (const step of steps) {
    if (!options.remote && (step !== top || steps.length === 1)) await stop(step.id);
    for (const member of step.team) {
      await stop(member);
      await calls.removeChat(member);
    }
    if (!(await calls.removeChat(step.id))) return false;
    await calls.removeRecord(step.id);
  }
  return true;
}

export function removalText(children: number): string {
  const base = "This removes the captain, the conversation, and anyone on their team.";
  if (children <= 0) return base;
  return children === 1
    ? `${base} It also removes their child captain, with its conversation and team.`
    : `${base} It also removes their ${children} child captains, with their conversations and teams.`;
}

// ---------- Moving ----------

/** Why this captain has to stay in its project. Empty when it may move. */
export function moveBlocked(view: Pick<CaptainOverview, "captains">, id: string): string {
  const row = view.captains.find((captain) => captain.id === id);
  if (row?.child) {
    const parent = view.captains.find((captain) => captain.id === row.child!.parent_captain_id)?.name;
    return `A child captain stays in the same project as ${parent || "its parent"}.`;
  }
  if (childrenOf(view, id).length) return "This captain has child captains here, so it can't move to another project.";
  return "";
}
