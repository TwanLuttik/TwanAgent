import { isSameProject, type SidebarThread } from "./all-projects.ts";
import { channelItems, isQuietReply, type ChannelItem } from "./captain.ts";
import { isChildInternalText } from "./captain-children.ts";
import { isGlobalCaptainHome } from "./captain-profile.ts";
import { captainBadge, captainWorking, loudestBadge, type CaptainBadge, type CaptainOverview } from "./captain-settings.ts";
import type { ChatMessage } from "./chat-types.ts";
import { parsedStamp } from "./relative-time.ts";

/** Instructions the runtime writes for the model. The header alone often fills a clipped preview. */
const INTERNAL_HEADS = [
  /^\[Report from team member\b/i,
  /^\[Automatic(?: follow-up| check| notice)?[\].,]/i,
  /^\[Handoff from [^\]]*?(?:, another captain|…$)/i,
  /^\[One-time follow-up you scheduled\b/i,
  /^\[Scheduled routine[.\]]/i,
  /^\[Retry requested by the user\b/i,
  /^\[New message from (?:the user|the captain) about your task\b/i,
  /^\[[^\]]*\bnot a (?:new )?message from (?:the user|the captain)\b/i,
];

/** Text written for the model, or the reply that means there is nothing to say. */
export function isInternalCaptainText(text: string): boolean {
  const line = text.trim();
  if (!line) return false;
  if (isQuietReply(line) || isChildInternalText(line)) return true;
  return line.startsWith("[") && INTERNAL_HEADS.some((head) => head.test(line));
}

const PREVIEW_MAX = 140;

function inline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_all, alt: string) => alt || "Image")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    // A clipped preview can end inside a link.
    .replace(/!?\[([^\]]*)\]\([^)]*…?$/, "$1…")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/<\/?(?:br|p|div|span|b|i|em|strong|details|summary|kbd|sub|sup|code)\b[^>]*>/gi, " ")
    .replace(/(\*\*\*|___)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1$2")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*]|[^\s*])\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_]|[^\s_])_(?!\w)/g, "$1$2")
    // Markers left open where the preview was cut.
    .replace(/(^|[\s(])(?:\*\*|~~)(?=\S)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1");
}

function block(line: string): string {
  let out = line.trim();
  if (/^(?:[-*_]\s*){3,}$/.test(out)) return "";
  if (/^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(out)) return "";
  out = out.replace(/^(?:>\s?)+/, "");
  out = out.replace(/^#{1,6}\s+/, "").replace(/\s+#{2,6}$/, "");
  out = out.replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "");
  out = out.replace(/^\[[ xX]\]\s+/, "");
  if (/^\|.*\|$/.test(out)) out = out.slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ");
  return out;
}

/** One plain line of a markdown message. Also copes with a line that was flattened and clipped. */
export function plainCaptainLine(source: string, max = PREVIEW_MAX): string {
  let text = source.slice(0, 1200).replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?(?:-->|$)/g, " ").trim();
  if (!text) return "";
  const fence = /(?:```|~~~)[\w+-]*[ \t]*\n?([\s\S]*?)(?:```|~~~|$)/g;
  const prose = text.replace(fence, " ");
  if (/[\p{L}\p{N}]/u.test(prose)) text = prose;
  else text = text.replace(fence, " $1 ");

  text = text.split("\n").map(block).filter(Boolean).join(" ");

  const code: string[] = [];
  text = text.replace(/`+([^`]+)`+/g, (_all, body: string) => `\u0000${code.push(body.trim()) - 1}\u0000`);
  text = inline(text)
    // Block markers stranded mid-line once newlines were flattened.
    .replace(/(^|\s)#{2,6}\s+/g, "$1")
    .replace(/\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/g, " ")
    .replace(/:\s+[-*•]\s+(?:\[[ xX]\]\s+)?/g, ": ")
    .replace(/(^|\s)[-*]\s+\[[ xX]\]\s+/g, "$1")
    .replace(/`/g, "");
  text = text.replace(/\u0000(\d+)\u0000/g, (_all, index: string) => code[Number(index)] ?? "");
  text = text.replace(/\s+/g, " ").trim();
  if (!/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text)) return "";
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The last thing said in a captain chat. */
export type CaptainLast = {
  preview: string;
  updatedAt: string;
  /** There are messages, but none of them is meant to be read here. */
  hidden: boolean;
};

const NOTHING: CaptainLast = { preview: "", updatedAt: "", hidden: false };

export function captainLastFromLine(raw: string | undefined, updatedAt = ""): CaptainLast {
  const line = (raw ?? "").trim();
  if (!line) return { ...NOTHING, updatedAt };
  const preview = isInternalCaptainText(line) ? "" : plainCaptainLine(line);
  return { preview, updatedAt, hidden: !preview };
}

function spoken(item: ChannelItem): boolean {
  if (item.kind === "note") return false;
  if (isInternalCaptainText(item.text)) return false;
  // A member's status lines are bookkeeping, not a message.
  if (item.kind === "teammate" && /^(?:working\.?$|approved:|needs approval)/i.test(item.text.trim())) return false;
  return true;
}

/** The newest post the channel itself would show. */
export function captainLastFromMessages(messages: readonly ChatMessage[], updatedAt = ""): CaptainLast {
  const items = channelItems(messages as ChatMessage[]);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (!spoken(item)) continue;
    const preview = plainCaptainLine(item.text);
    if (preview) return { preview, updatedAt, hidden: false };
  }
  const any = messages.some((row) => (row?.role === "user" || row?.role === "assistant") && String(row.content ?? "").trim());
  return { preview: "", updatedAt, hidden: any };
}

type ListedChat = Pick<SidebarThread, "id" | "path" | "homes" | "kind" | "preview" | "updatedAt">;

/** The sidebar row of each captain. Another project's chat that reuses the id does not count. */
export function captainThreads<T extends ListedChat>(
  captains: readonly { id: string; path: string }[],
  threads: readonly T[],
): Map<string, T> {
  const found = new Map<string, T>();
  if (!captains.length) return found;
  const wanted = new Map(captains.map((row) => [row.id, row.path]));
  for (const thread of threads) {
    const home = wanted.get(thread.id);
    if (home === undefined) continue;
    const atHome = isSameProject(thread.path, home) || (thread.homes ?? []).some((path) => isSameProject(path, home));
    if (atHome) found.set(thread.id, thread);
    else if (thread.kind === "captain" && !found.has(thread.id)) found.set(thread.id, thread);
  }
  return found;
}

/** What a read of the transcript found, and the listed line it was read against. */
export type CaptainRead = CaptainLast & { base: string };

function newer(a: string, b: string): string {
  const left = parsedStamp(a);
  const right = parsedStamp(b);
  if (!Number.isFinite(right)) return a;
  if (!Number.isFinite(left)) return b;
  return right > left ? b : a;
}

/** The listed line wins once it moves on to something readable. */
export function mergeCaptainLast(listed: Pick<ListedChat, "preview" | "updatedAt"> | undefined, read: CaptainRead | undefined): CaptainLast {
  const own = listed ? captainLastFromLine(listed.preview, listed.updatedAt) : NOTHING;
  if (!read) return own;
  const updatedAt = newer(own.updatedAt, read.updatedAt);
  if (own.preview && listed!.preview !== read.base) return { ...own, updatedAt };
  const preview = read.preview || own.preview;
  return { preview, updatedAt, hidden: !preview && (read.hidden || own.hidden) };
}

/** Whether the sidebar row alone leaves this captain without a preview. */
export function captainNeedsRead(
  home: string,
  listed: Pick<ListedChat, "preview"> | undefined,
  knownHome: boolean,
): boolean {
  if (listed) return !captainLastFromLine(listed.preview).preview;
  // Reading an unknown folder would create an empty store for it.
  return isGlobalCaptainHome(home) || knownHome;
}

/** Changes when a captain starts, stops, or has news. */
export function captainMotion(view: CaptainOverview, id: string, running: boolean): { key: string; working: boolean } {
  const row = view.captains.find((captain) => captain.id === id);
  const working = running || captainWorking(view, id);
  return { key: `${working ? 1 : 0}:${row?.activity ?? 0}`, working };
}

export function sidebarCaptainBadge(
  view: CaptainOverview,
  id: string,
  options: { running: boolean; current: boolean; asking: boolean },
): CaptainBadge {
  let badge: CaptainBadge = options.asking ? "needs you" : captainBadge(view, id);
  if (badge !== "needs you" && options.running) badge = "working";
  if (options.current && badge === "unread") badge = "";
  return badge;
}

export { loudestBadge };

const ownersOf = (rows: readonly { captain_id: string }[]) => [...new Set(rows.map((row) => row.captain_id))];

/**
 * The part of the overview the sidebar reads. Of members and approvals it only
 * asks whose they are, so a member's next step leaves this unchanged.
 */
export function sidebarBoard(view: CaptainOverview): CaptainOverview {
  return {
    loaded: view.loaded,
    captains: view.captains,
    approvals: ownersOf(view.approvals).map((captain_id) => ({ id: "", captain_id, member_id: "", who: "", action: "", created_at: 0 })),
    members: ownersOf(view.members).map((captain_id) => ({ id: "", captain_id, name: "", role: "", status: "", started_at: 0 })),
  };
}

/** The second line of a captain row. `quiet` marks a stand-in for a missing message. */
export function captainSecondLine(badge: CaptainBadge, last: CaptainLast): { text: string; quiet: boolean } {
  if (badge === "needs you") return { text: "Needs you", quiet: false };
  if (badge === "working") return { text: "Working…", quiet: false };
  if (last.preview) return { text: last.preview, quiet: false };
  if (badge === "unread") return { text: "New message", quiet: false };
  return { text: last.hidden ? "Nothing new" : "No messages yet", quiet: true };
}

/** A search shows its matches even when the chat list was folded. `duringSearch` is a fold made while searching. */
export function chatsFolded(saved: boolean, query: string, duringSearch = false): boolean {
  return query.trim() ? duringSearch : saved;
}
