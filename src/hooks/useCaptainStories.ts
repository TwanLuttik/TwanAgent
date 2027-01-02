import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { channelShell, type ChannelItem, type TeamMember } from "../lib/captain";
import { childrenOf, childStatus, type ChildStatus } from "../lib/captain-children";
import { captainLink, subscribeCaptainLink, type CaptainLink } from "../lib/captain-link";
import type { MacroRunStatus } from "../lib/captain-macros";
import { captainCan, type CaptainApproval, type LiveCaptainMember, type StoredCaptain } from "../lib/captain-settings";
import { shareFeedItems, shareRows } from "../lib/captain-share";
import { buildStories, withoutOutside, type LooseChild } from "../lib/captain-story";
import { shareStories, storyViews, type EntryState } from "../lib/captain-story-view";
import { sharedFeed, withLiveRuns, withMacroRuns, type MacroAnchor } from "../lib/captain-timeline";
import type { ChatMessage } from "../lib/chat-types";
import { useTranscriptPreview } from "../lib/transcript-open";
import { useMainSlice } from "../views/main/context";
import { useCaptainSelect, useShared } from "./useCaptainSelect";
import { useCaptainMacroScope, useMacroSelect } from "./useMacros";

const FIELDS = ["shellWaits"] as const;
const NONE: ChatMessage[] = [];
/** The chat a transcript was first shown for. Selecting another chat changes the id before its messages arrive. */
const owners = new WeakMap<ChatMessage[], string>();

function ownRows(chatId: string, rows: ChatMessage[] | undefined): ChatMessage[] {
  if (!rows?.length) return NONE;
  const owner = owners.get(rows);
  if (!owner) owners.set(rows, chatId);
  return !owner || owner === chatId ? rows : NONE;
}

/** Longest the timeline waits for the rest of a transcript before listing unmatched members. */
const PARTIAL_MS = 1500;

/** The transcript is missing or only its end is in, and the rest is on its way. */
function usePartial(chatId: string, rows: ChatMessage[]): boolean {
  const preview = useTranscriptPreview();
  const partial = rows === NONE || (preview?.id === chatId && preview.messages === rows);
  const [late, setLate] = useState("");
  useEffect(() => {
    if (!partial) return;
    const id = window.setTimeout(() => setLate(chatId), PARTIAL_MS);
    return () => window.clearTimeout(id);
  }, [chatId, partial]);
  return partial && late !== chatId;
}

const MACRO: Record<MacroRunStatus, EntryState> = { running: "working", waiting: "waiting", done: "done", failed: "failed", stopped: "stopped", interrupted: "lost", declined: "stopped" };

export function useCaptainLink(id: string): CaptainLink | null {
  const read = () => captainLink(id);
  return useSyncExternalStore(subscribeCaptainLink, read, read);
}

const NO_APPROVALS: CaptainApproval[] = [];
const shareApprovals = (prev: CaptainApproval[], next: CaptainApproval[]) => shareRows(prev, next, (row) => row.id);

/** One member's live status. Rows of other members don't render when it changes. */
export const useLiveMember = (id: string) => useCaptainSelect((board) => (id ? board.members.find((row) => row.id === id) : undefined));

export const useMemberApprovals = (id: string) => useCaptainSelect((board) => (id ? board.approvals.filter((row) => row.member_id === id) : NO_APPROVALS), shareApprovals);

/** The captain's team work as stories, read against what is live now. */
export function useCaptainStories({
  chatId,
  home,
  stored,
  messages,
  posts,
  members,
  live,
  approvals,
  running,
}: {
  chatId: string;
  home: string;
  stored: StoredCaptain | undefined;
  messages: ChatMessage[];
  posts: ChannelItem[];
  members: TeamMember[];
  live: LiveCaptainMember[];
  approvals: CaptainApproval[];
  running: boolean;
}) {
  const link = useCaptainLink(chatId);
  if (link?.messages.length) owners.set(link.messages, chatId);
  const rows = link?.messages ?? ownRows(chatId, messages);
  const feed = link?.feed ?? sharedFeed(rows);
  const busy = Boolean(link?.running || running || stored?.busy);

  const scope = useShared(useCaptainMacroScope(chatId, home));
  const runs = useMacroSelect(scope, (board) => board.runs);
  const anchors = useShared(useMemo(() => runs.filter((r) => r.captain_id === chatId).map(({ id, name, status, started_by, captain_id, started_at }): MacroAnchor => ({ id, name, status, started_by, captain_id, started_at })), [runs, chatId]));
  const macros = useShared(useMemo(() => Object.fromEntries(anchors.map((r) => [r.id, MACRO[r.status] ?? "done"])), [anchors]));

  // Status text changes often and moves no story.
  const crew = useShared(useMemo(() => live.map(({ id, name, role, status, started_at }) => ({ id, name, role, started_at, status: status === "Queued" ? status : "" })), [live]));
  const items = useShared(useMemo(() => withLiveRuns(withMacroRuns(feed.items, anchors, chatId), crew), [feed.items, anchors, chatId, crew]), shareFeedItems);

  const children = useCaptainSelect((board) => Object.fromEntries(childrenOf(board, chatId).map((row) => [row.id, childStatus(board, row)])) as Record<string, ChildStatus>);
  const kids = useCaptainSelect((board) => childrenOf(board, chatId).map((row): LooseChild => ({ id: row.id, name: row.name, task: row.settings.job, summary: row.child?.summary ?? "", at: row.created_at })));

  const { shellWaits } = useMainSlice(FIELDS);
  const shell = useShared(useMemo(() => (shellWaits?.length ? channelShell(posts, shellWaits, members.map((m) => m.id)) : null), [shellWaits, posts, members]));
  const waiting = useShared(useMemo(() => [...approvals.map((a) => a.member_id), shell?.chatId ?? ""].filter(Boolean), [approvals, shell]));

  const roster = useShared(useMemo(() => members.map((m) => ({ ...m, updatedAt: "", model: "", ...(m.status === "working" || m.status === "needs you" ? { preview: "" } : {}) })), [members]));
  const partial = usePartial(chatId, rows);
  const stories = useMemo(() => {
    const all = buildStories(rows, items, roster, kids);
    return partial ? withoutOutside(all) : all;
  }, [rows, items, roster, kids, partial]);
  const tracked = Boolean(stored);
  const views = useShared(useMemo(() => storyViews(stories, items, { busy, live: crew, waiting, children, macros, tracked }), [stories, items, busy, crew, waiting, children, macros, tracked]), shareStories);

  return { views, loading: partial && !views.length && (roster.length > 0 || kids.length > 0), items: feed.items, asking: feed.asking, shell, scope, linked: Boolean(link), summaries: captainCan(stored, "team_summary") };
}
