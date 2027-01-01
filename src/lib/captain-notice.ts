import type { CaptainApproval, CaptainNews } from "./captain-settings.ts";
import { TURN_FAILURE_PREFIX } from "./chat-types.ts";

export type NoticeKind = "update" | "question" | "approval" | "error";

export type NoticeSpan = { text: string; style?: "code" | "bold" };

export type CaptainNotice = {
  key: string;
  captainId: string;
  name: string;
  home: string;
  kind: NoticeKind;
  /** What happened, shown beside the name. */
  label: string;
  /** A heading the message opened with. */
  title: string;
  body: NoticeSpan[];
  /** The command or action waiting for approval. */
  action: string;
  /** The member asking. Empty when the captain asks itself. */
  who: string;
  /** Id of the approval this notice can answer. */
  approvalId: string;
  at: number;
};

/** `captain_db::log` keeps this many characters. */
const LOGGED_CHARS = 300;
export const MAX_NOTICES = 3;

const LABELS: Record<NoticeKind, string> = {
  update: "New update",
  question: "Has a question",
  approval: "Needs approval",
  error: "Couldn't continue",
};

export function noticeLifetime(kind: NoticeKind): number {
  return kind === "update" ? 10_000 : 20_000;
}

const APPROVAL = /^([^\n]*?)\s*needs approval: ([\s\S]*)$/;

function approvalFor(row: Pick<CaptainNews, "captain_id" | "text">, approvals: readonly CaptainApproval[]): CaptainApproval | undefined {
  const logged = row.text.trim();
  const cut = [...logged].length >= LOGGED_CHARS;
  return [...approvals]
    .reverse()
    .find((item) => {
      if (item.captain_id !== row.captain_id) return false;
      const full = `${item.who} needs approval: ${item.action}`.trim();
      return full === logged || (cut && full.startsWith(logged));
    });
}

/** Only a command that fits on the card whole can be approved from it. */
export function canApproveInline(action: string): boolean {
  const text = action.trim();
  return text.length > 0 && text.length <= 90 && !/[\n\r]/.test(text);
}

export function noticeFrom(row: CaptainNews, key: string, approvals: readonly CaptainApproval[] = [], now = Date.now()): CaptainNotice {
  const name = row.name.trim() || "Captain";
  let text = row.text.trim();
  const base = { key, captainId: row.captain_id, name, home: row.home, title: "", body: [], action: "", who: "", approvalId: "", at: row.at || now };

  if (row.kind === "needs_you") {
    const match = approvalFor(row, approvals);
    const parsed = APPROVAL.exec(text);
    if (match || parsed) {
      const who = (match ? match.who : parsed![1]).trim();
      const member = match ? (match.member_id ? who : "") : who === name ? "" : who;
      return {
        ...base,
        kind: "approval",
        label: LABELS.approval,
        who: member,
        action: (match ? match.action : parsed![2]).trim(),
        approvalId: match?.id ?? "",
      };
    }
    return { ...base, kind: "question", label: LABELS.question, ...noticeText(text, "Open the chat to answer.") };
  }

  let kind: NoticeKind = row.kind === "error" ? "error" : "update";
  let who = "";
  if (text.startsWith(TURN_FAILURE_PREFIX)) text = text.slice(TURN_FAILURE_PREFIX.length);
  else if (kind === "update") {
    // A member's own report arrives as `Name: report` when the captain won't follow up.
    const failed = new RegExp(`^([^\\n:*\`]{1,60}): ${TURN_FAILURE_PREFIX}`).exec(text);
    if (failed) {
      kind = "error";
      who = failed[1].trim();
      text = text.slice(failed[0].length);
    }
  }
  if (kind === "error") text = text.charAt(0).toUpperCase() + text.slice(1);
  const fallback = kind === "error" ? "Something went wrong. Open the chat for details." : "Open the chat to see what's new.";
  return { ...base, kind, label: LABELS[kind], who, ...noticeText(text, fallback) };
}

/** Markdown flattened for a small card. Code and bold survive. */
export function noticeText(source: string, fallback = ""): { title: string; body: NoticeSpan[] } {
  const raw = source.trim();
  const cut = [...raw].length >= LOGGED_CHARS;
  const lines: string[] = [];
  let title = "";
  let fenced = false;
  let code = "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      if (!code) code = trimmed;
      continue;
    }
    if (!trimmed || /^([-*_]\s*){3,}$/.test(trimmed) || /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(trimmed)) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed)?.[1] ?? /^\*\*([^*]{1,60}?):?\*\*:?$/.exec(trimmed)?.[1];
    if (heading !== undefined && !title && !lines.length) {
      title = heading.replace(/[*`]/g, "").replace(/:$/, "").trim();
      continue;
    }
    let text = (heading ?? trimmed)
      .replace(/^(>\s?)+/, "")
      .replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, "");
    if (/^\|.*\|$/.test(text)) text = text.slice(1, -1).split("|").map((cell) => cell.trim()).filter(Boolean).join(" · ");
    text = text
      .replace(/!?\[([^\]]*)\]\([^)]*\)?/g, "$1")
      .replace(/(^|[\s(])[*_]([^*_\s](?:[^*_]*[^*_\s])?)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
      .trim();
    if (!text) continue;
    // Lines run together, so one without punctuation gets a stop.
    const last = lines.length - 1;
    if (last >= 0 && !/[.!?:;,…)\]"'`*]$/.test(lines[last])) lines[last] += ".";
    lines.push(text);
  }
  let flat = lines.join(" ").replace(/\s+/g, " ");
  if (!flat && code) flat = `\`${code.replace(/`/g, "")}\``;
  if (!flat && title) {
    flat = title;
    title = "";
  }
  if (!flat) flat = fallback;
  else if (cut && !fenced) flat = `${flat.replace(/\s+\S*$/, "").replace(/[\s.,;:]+$/, "")}…`;
  return { title, body: spans(flat) };
}

function spans(text: string): NoticeSpan[] {
  const out: NoticeSpan[] = [];
  const add = (part: string, style?: NoticeSpan["style"]) => {
    if (!part) return;
    const prev = out[out.length - 1];
    if (prev && prev.style === style) prev.text += part;
    else out.push(style ? { text: part, style } : { text: part });
  };
  const pattern = /`([^`]+)`|\*\*(.+?)\*\*|__([^_]+)__/g;
  const plain = (part: string) => add(part.replace(/\*\*|`/g, ""));
  let from = 0;
  for (const hit of text.matchAll(pattern)) {
    plain(text.slice(from, hit.index));
    if (hit[1] !== undefined) add(hit[1], "code");
    else add((hit[2] ?? hit[3]).replace(/`/g, ""), "bold");
    from = hit.index + hit[0].length;
  }
  plain(text.slice(from));
  return out;
}

/** One notice per captain, newest last. Plain updates make room first. */
export function addNotice(list: readonly CaptainNotice[], next: CaptainNotice): CaptainNotice[] {
  const kept = list.filter((row) => row.captainId !== next.captainId);
  while (kept.length >= MAX_NOTICES) {
    const spare = kept.findIndex((row) => row.kind === "update");
    kept.splice(spare < 0 ? 0 : spare, 1);
  }
  return [...kept, next];
}

/** Drops notices whose approval was answered or withdrawn elsewhere. */
export function liveNotices(list: CaptainNotice[], approvals: readonly CaptainApproval[]): CaptainNotice[] {
  const kept = list.filter((row) => !row.approvalId || approvals.some((item) => item.id === row.approvalId));
  return kept.length === list.length ? list : kept;
}

export function noticeAge(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}
