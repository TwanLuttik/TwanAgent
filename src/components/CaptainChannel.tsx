import { useRef, useState, useSyncExternalStore } from "react";
import type { ChatMessage } from "../lib/chat-types.ts";
import { channelItems, hideQuietDraft, shellOnRow, type ChannelItem, type ChannelStatus } from "../lib/captain.ts";
import type { CaptainApproval } from "../lib/captain-settings.ts";
import { answerCaptainApproval, captainOverview, subscribeCaptains } from "../lib/captain-store.ts";
import { loadCaptainProfiles, subscribeCaptainProfiles, type CaptainAvatarType } from "../lib/captain-profile.ts";
import { CaptainAvatar } from "./CaptainAvatar";
import { ChatMarkdown } from "./ChatMarkdown";
import { formatMessageTime } from "../lib/relative-time.ts";
import { bubbleClass, focusRing } from "./ui/styles";

type ShellWait = { chatId: string; command: string };
type ShellAnswer = (approved: boolean, chatId: string) => void;
type Row = ChannelItem & { live?: boolean };

export function CaptainChannel({
  messages,
  streamText = "",
  shell = null,
  chatId = "",
  onOpenTeammate,
  onAnswer,
  onShell,
}: {
  messages: ChatMessage[];
  streamText?: string;
  shell?: ShellWait | null;
  chatId?: string;
  onOpenTeammate: (id: string) => void;
  onAnswer: (text: string) => void;
  onShell: ShellAnswer;
}) {
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const profile = profiles.find((row) => row.id === chatId);
  const captainName = profile?.name.trim() || "Captain";
  const avatar = profile?.avatar ?? "wave";
  const color = profile?.color ?? "blue";
  const seed = profile?.seed ?? 0;
  const items = channelItems(messages);
  const draft = streamText.trim();
  const last = items[items.length - 1];
  const showDraft =
    Boolean(draft) &&
    !hideQuietDraft(messages, draft) &&
    !(last?.kind === "captain" && last.text === draft);
  const liveAt = useLiveStamp(showDraft);
  const rows: Row[] = showDraft
    ? [...items, { kind: "captain", text: draft, options: [], at: liveAt, live: true }]
    : items;
  const attached = shell ? items.some((item) => shellOnRow(item, shell)) : false;
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const waiting = board.approvals.filter((row) => row.captain_id === chatId);
  const placed = new Map<number, CaptainApproval>();
  const loose: CaptainApproval[] = [];
  for (const row of waiting) {
    let at = -1;
    for (let i = rows.length - 1; i >= 0 && row.member_id; i--) {
      const item = rows[i];
      if (item.kind !== "teammate" || item.id !== row.member_id) continue;
      if (item.status === "needs you") at = i;
      break;
    }
    if (at >= 0 && !placed.has(at)) placed.set(at, row);
    else loose.push(row);
  }
  const answer = (row: CaptainApproval) => (approved: boolean) => {
    void answerCaptainApproval(row, approved).catch(() => undefined);
  };
  return (
    <div className="flex flex-col">
      {rows.length === 0 ? (
        <p className="m-0 text-center text-[13px] text-muted">Give the captain a goal.</p>
      ) : null}
      {rows.map((item, index) => (
        item.kind === "note" ? (
          <p key={index} className="m-0 mt-6 text-center text-[12px] text-muted first:mt-0">
            {item.text}
            {item.at ? <Stamp at={item.at} time={formatMessageTime(item.at)} className="ml-2" /> : null}
          </p>
        ) : <ChannelPost
          key={index}
          item={item}
          grouped={index > 0 && sameSpeaker(rows[index - 1], item)}
          shell={placed.has(index) ? { chatId, command: placed.get(index)!.action } : shellOnRow(item, shell) ? shell : null}
          captainName={captainName}
          avatar={avatar}
          color={color}
          seed={seed}
          onOpenTeammate={onOpenTeammate}
          onAnswer={onAnswer}
          onShell={placed.has(index) ? answer(placed.get(index)!) : onShell}
        />
      ))}
      {loose.map((row) => (
        <div key={row.id} className={`mt-4 ${bubbleClass} px-3 py-2.5 text-[13px] text-ink`}>
          <span className="font-semibold">{row.who || captainName}</span> <Status status="needs you" />
          <ShellActions command={row.action} chatId={chatId} onShell={answer(row)} showCommand />
        </div>
      ))}
      {shell && !attached ? (
        <ShellActions command={shell.command} chatId={shell.chatId} onShell={onShell} showCommand />
      ) : null}
    </div>
  );
}

/** Keep one clock time for a reply that is still streaming. */
function useLiveStamp(live: boolean): string {
  const stamp = useRef("");
  if (live) {
    if (!stamp.current) stamp.current = new Date().toISOString();
  } else {
    stamp.current = "";
  }
  return stamp.current;
}

function sameSpeaker(left: Row, right: Row): boolean {
  if (left.kind !== right.kind || left.kind === "handoff" || left.kind === "note") return false;
  if (left.kind === "teammate" && right.kind === "teammate") return left.id === right.id && left.name === right.name;
  return true;
}

function ChannelPost({
  item,
  grouped,
  shell,
  captainName,
  avatar,
  color,
  seed,
  onOpenTeammate,
  onAnswer,
  onShell,
}: {
  item: Exclude<Row, { kind: "note" }>;
  grouped: boolean;
  shell: ShellWait | null;
  captainName: string;
  avatar: CaptainAvatarType;
  color: string;
  seed: number;
  onOpenTeammate: (id: string) => void;
  onAnswer: (text: string) => void;
  onShell: ShellAnswer;
}) {
  const openId = item.kind === "teammate" ? item.id : "";
  const mine = item.kind === "user";
  const name = mine ? "You" : item.kind === "captain" ? captainName : item.name;
  const face = speakerFace(item.kind, name);
  const status = item.kind === "handoff" ? (item.id ? "handed this over" : "reported back") : item.kind === "teammate" && item.status !== "done" ? item.status : "";
  const at = item.at?.trim() ?? "";
  const time = at ? formatMessageTime(at) : "";
  return (
    <div className={`flex items-start gap-2.5 ${mine ? "flex-row-reverse" : ""} ${grouped ? "mt-2" : "mt-6 first:mt-0"}`}>
      {grouped ? (
        <span className="w-5 shrink-0" aria-hidden />
      ) : item.kind === "captain" ? (
        <CaptainAvatar
          type={avatar}
          color={color}
          seed={seed}
          className="size-5 shrink-0 rounded-full [image-rendering:pixelated]"
        />
      ) : (
        <Avatar letter={face.letter} className={face.className} />
      )}
      <div className={`min-w-0 flex-1 ${mine ? "flex flex-col items-end" : ""}`}>
        {grouped ? null : (
          <div className={`mb-1.5 flex min-w-0 items-baseline gap-2 ${mine ? "justify-end" : ""}`}>
            <span className="truncate text-[13px] leading-none font-semibold text-ink">{name}</span>
            {status ? <Status status={status} /> : null}
            {time ? <Stamp at={at} time={time} /> : null}
          </div>
        )}
        <div
          className={`channel-bubble ${bubbleClass} w-max max-w-full px-3 py-2.5 text-[13px] leading-relaxed text-ink ${
            mine ? "ml-auto" : ""
          } ${openId ? `cursor-pointer hover:bg-wash ${focusRing}` : ""}`}
          role={openId ? "button" : undefined}
          tabIndex={openId ? 0 : undefined}
          onClick={openId ? () => onOpenTeammate(openId) : undefined}
          onKeyDown={
            openId
              ? (event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onOpenTeammate(openId);
                }
              : undefined
          }
        >
          {item.kind === "user" ? (
            <p className="m-0 whitespace-pre-wrap text-[13px] leading-relaxed">{item.text}</p>
          ) : item.kind === "teammate" ? (
            <Report text={item.text} />
          ) : (
            <ChatMarkdown text={item.text} live={item.live} className="text-[13px] leading-relaxed text-ink" />
          )}
          {item.kind === "captain" && item.options.length ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {item.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => onAnswer(option)}
                  className="rounded-full border border-line bg-canvas px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-wash"
                >
                  {option}
                </button>
              ))}
            </div>
          ) : null}
          {shell ? (
            <ShellActions
              command={shell.command}
              chatId={shell.chatId}
              onShell={onShell}
              showCommand={!item.text.includes(shell.command)}
            />
          ) : null}
        </div>
        {grouped && time ? (
          <Stamp at={at} time={time} className="mt-1" />
        ) : null}
      </div>
    </div>
  );
}

/** A member's report. Long ones open on request. */
function Report({ text }: { text: string }) {
  const [full, setFull] = useState(false);
  const long = text.length > 900;
  const shown = long && !full ? `${text.slice(0, 700).trimEnd()}…` : text;
  return (
    <>
      <ChatMarkdown text={shown} className="text-[13px] leading-relaxed text-ink" />
      {long ? (
        <button
          type="button"
          className="mt-1.5 cursor-pointer text-[12px] font-medium text-muted hover:text-ink"
          onClick={(event) => {
            event.stopPropagation();
            setFull(!full);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {full ? "Show less" : "Show more"}
        </button>
      ) : null}
    </>
  );
}

function Stamp({ at, time, className = "" }: { at: string; time: string; className?: string }) {
  return (
    <time dateTime={at} title={at} className={`shrink-0 text-[11px] leading-none tabular-nums text-muted/55 ${className}`}>
      {time}
    </time>
  );
}

function speakerFace(kind: Row["kind"], name: string): { letter: string; className: string } {
  if (kind === "user") return { letter: "Y", className: "bg-inset text-ink" };
  const role = name.trim().toLowerCase();
  if (role === "scout") return { letter: "S", className: "bg-ok/15 text-ok" };
  if (role === "builder") return { letter: "B", className: "bg-warn/15 text-warn" };
  if (role === "reviewer") return { letter: "R", className: "bg-accent/15 text-accent" };
  return { letter: name.trim().slice(0, 1).toUpperCase() || "T", className: "bg-inset text-ink" };
}

function Avatar({ letter, className }: { letter: string; className: string }) {
  return (
    <span
      className={`flex size-5 shrink-0 items-center justify-center rounded-[6px] text-[13px] leading-none font-semibold ${className}`}
    >
      {letter}
    </span>
  );
}

function Status({ status }: { status: Exclude<ChannelStatus, "done"> | string }) {
  const tone = status === "needs you" ? "text-warn" : status === "stopped" ? "text-err" : "text-muted";
  return <span className={`text-[11px] ${tone}`}>{status}</span>;
}

function ShellActions({
  command,
  chatId,
  onShell,
  showCommand,
}: {
  command: string;
  chatId: string;
  onShell: ShellAnswer;
  showCommand: boolean;
}) {
  return (
    <div className="mt-2" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      {showCommand ? (
        <pre className="mb-2 overflow-auto rounded-[6px] bg-inset px-2.5 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-muted">
          {command}
        </pre>
      ) : null}
      <div className="flex gap-1.5">
        <button
          type="button"
          className="rounded-[6px] bg-accent px-2.5 py-1 text-[12px] font-medium text-on-accent hover:bg-accent-hover"
          onClick={() => onShell(true, chatId)}
        >
          Approve
        </button>
        <button
          type="button"
          className="rounded-[6px] border border-line bg-panel px-2.5 py-1 text-[12px] text-ink hover:bg-wash"
          onClick={() => onShell(false, chatId)}
        >
          Skip
        </button>
      </div>
    </div>
  );
}
