import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { ChatMessage } from "../lib/chat-types.ts";
import {
  captainActivityLabel,
  channelItems,
  hideQuietDraft,
  shellOnRow,
  type ChannelItem,
  type ChannelStatus,
} from "../lib/captain.ts";
import { captainAvatarColor, captainBubbleFill } from "../lib/captain-avatar.ts";
import { feedSlots, feedTimeLabel } from "../lib/captain-feed.ts";
import type { CaptainApproval } from "../lib/captain-settings.ts";
import { answerCaptainApproval, captainOverview, subscribeCaptains } from "../lib/captain-store.ts";
import {
  isGlobalCaptainHome,
  loadCaptainProfiles,
  subscribeCaptainProfiles,
  type CaptainProfile,
} from "../lib/captain-profile.ts";
import { setCaptainSettingsOpen } from "../lib/create-captain.ts";
import { isProviderRetryStatus } from "../lib/turn.ts";
import { CaptainAvatar } from "./CaptainAvatar";
import { ChatMarkdown, PlainLinks } from "./ChatMarkdown";
import { StepElapsed } from "./RunningElapsed";
import { Symbol } from "./Symbol";
import { formatMessageTime } from "../lib/relative-time.ts";
import { Button } from "./ui/button";
import { focusRing } from "./ui/styles";

type ShellWait = { chatId: string; command: string };
type ShellAnswer = (approved: boolean, chatId: string) => void;
type Row = ChannelItem & { live?: boolean };

const TEXT = "text-[13px] leading-[1.5]";

/** The saved look of one captain, with defaults for captains made before profiles. */
export function useCaptainProfile(chatId: string, title = "", home = ""): CaptainProfile {
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  return (
    profiles.find((row) => row.id === chatId) ?? {
      id: chatId,
      name: title.trim() || "Captain",
      project: home && !isGlobalCaptainHome(home) ? home : "",
      avatar: "wave",
      color: "blue",
      seed: 0,
    }
  );
}

function profileName(profile: CaptainProfile): string {
  return profile.name.trim() || "Captain";
}

function Face({ profile, size, still = true }: { profile: CaptainProfile; size: string; still?: boolean }) {
  return (
    <CaptainAvatar
      still={still}
      type={profile.avatar}
      color={profile.color}
      seed={profile.seed}
      className={`${size} shrink-0 rounded-full [image-rendering:pixelated]`}
    />
  );
}

/** Floating name above the feed. Opens this captain's settings. */
export function CaptainHeader({
  chatId,
  title = "",
  home = "",
  running = false,
  tight = false,
}: {
  chatId: string;
  title?: string;
  home?: string;
  running?: boolean;
  /** No MCP or Skills pills share this row. */
  tight?: boolean;
}) {
  const board = useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
  const stored = board.captains.find((row) => row.id === chatId);
  const profile = useCaptainProfile(chatId, title, stored?.home || home);
  const busy = running || Boolean(stored?.busy) || board.members.some((row) => row.captain_id === chatId);
  const waiting = board.approvals.some((row) => row.captain_id === chatId);
  return (
    <div className={`channel-header-row pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center pt-1.5 ${tight ? "px-6" : "px-[min(11rem,28%)]"}`}>
      <button
        type="button"
        title="Captain settings"
        onClick={() => setCaptainSettingsOpen({ ...profile })}
        className={`channel-header pointer-events-auto flex h-8 max-w-[18rem] min-w-0 cursor-pointer items-center gap-2 rounded-full pr-3.5 pl-1.5 text-[13px] font-medium text-ink transition-colors ${focusRing}`}
      >
        <span className="relative flex shrink-0">
          <Face profile={profile} size="size-5" still={!busy} />
          {waiting || busy ? (
            <span
              className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-canvas ${waiting ? "bg-warn" : "bg-ok"}`}
              aria-hidden
            />
          ) : null}
        </span>
        <span className="truncate">{profileName(profile)}</span>
      </button>
    </div>
  );
}

/** What the captain is doing, under the last message. */
export function CaptainWorking({
  chatId,
  label,
  startedAt = 0,
  stepAt = 0,
  onStop,
}: {
  chatId: string;
  /** Empty when the captain is only waiting on the reader. */
  label: string;
  startedAt?: number;
  stepAt?: number;
  onStop?: () => void;
}) {
  const profile = useCaptainProfile(chatId);
  const down = label ? isProviderRetryStatus(label) : false;
  return (
    <div className="channel-enter mt-3.5 flex min-h-7 items-center gap-2.5 text-[12px]" aria-live="polite">
      {label ? (
        <>
          <Face profile={profile} size="size-7" still={false} />
          <span className={`min-w-0 truncate ${down ? "text-warn" : "channel-working"}`}>{label}</span>
          <StepElapsed startedAt={startedAt} stepAt={stepAt} className="tabular-nums text-[11px] text-muted/60" />
        </>
      ) : null}
      {onStop ? (
        <button
          type="button"
          className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium text-muted hover:bg-err/10 hover:text-err ${focusRing}`}
          onClick={onStop}
        >
          Stop all
        </button>
      ) : null}
    </div>
  );
}

export function captainWorkingLabel(profile: CaptainProfile, label: string): string {
  return captainActivityLabel(profileName(profile), label);
}

export function CaptainChannel({
  messages,
  streamText = "",
  shell = null,
  chatId = "",
  title = "",
  home = "",
  onOpenTeammate,
  onAnswer,
  onShell,
}: {
  messages: ChatMessage[];
  streamText?: string;
  shell?: ShellWait | null;
  chatId?: string;
  /** Name for a captain without a saved profile. */
  title?: string;
  /** Where this captain's conversation is stored. */
  home?: string;
  onOpenTeammate: (id: string) => void;
  onAnswer: (text: string) => void;
  onShell: ShellAnswer;
}) {
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const profile = useCaptainProfile(chatId, title);
  const captainName = profileName(profile);
  const tint = `rgb(${captainBubbleFill(captainAvatarColor(profile.color)).join(" ")})`;
  const items = channelItems(messages);
  const draft = streamText.trim();
  const last = items[items.length - 1];
  const showDraft =
    Boolean(draft) &&
    !hideQuietDraft(messages, draft) &&
    !(last?.kind === "captain" && last.text === draft);
  const liveAt = useLiveStamp(showDraft);
  // Only posts that arrive while the feed is open ease in.
  const settled = useRef(items.length);
  if (items.length < settled.current) settled.current = items.length;
  // A batch this large is history loading in, not new posts.
  const seen = useRef(items.length);
  if (items.length - seen.current > 3) settled.current = items.length;
  seen.current = items.length;
  const rows: Row[] = showDraft
    ? [...items, { kind: "captain", text: draft, options: [], at: liveAt, live: true }]
    : items;
  const layout = feedSlots(rows);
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
  const empty = rows.length === 0 && !loose.length && !shell;
  const stored = board.captains.find((row) => row.id === chatId);
  const homeless = isGlobalCaptainHome(stored?.home || home);
  const chooseProject = (
    <Button variant="primary" size="sm" onClick={() => setCaptainSettingsOpen({ ...profile, project: "" })}>
      Choose a project
    </Button>
  );
  return (
    <div className="channel-feed flex flex-col" style={{ "--bubble-mine": tint } as CSSProperties}>
      {empty ? (
        <div className="flex flex-col items-center gap-3 pt-[22vh] pb-8 text-center">
          <Face profile={profile} size="size-[54px]" still={homeless} />
          <p className="m-0 text-[13px] font-medium text-ink">{captainName}</p>
          <p className="m-0 -mt-2.5 max-w-[22rem] text-[13px] text-muted">
            {homeless ? "This captain has no project yet. Choose one before you message it." : "Give the captain a goal."}
          </p>
          {homeless ? chooseProject : null}
        </div>
      ) : null}
      {rows.map((item, index) => {
        const place = layout[index];
        const divider = place.at ? <Divider key={`at-${index}`} at={place.at} /> : null;
        if (item.kind === "note") {
          return [
            divider,
            <p key={index} className="m-0 mt-4 mb-1 flex items-center justify-center gap-1.5 text-center text-[12px] text-muted first:mt-0">
              <Symbol name="clock" className="size-3 shrink-0" />
              <span>{item.text}</span>
              {item.at && !place.at ? <Stamp at={item.at} time={formatMessageTime(item.at)} /> : null}
            </p>,
          ];
        }
        const other =
          item.kind === "handoff"
            ? profiles.find((row) => (item.id ? row.id === item.id : row.name.trim() === item.name))
            : undefined;
        return [
          divider,
          <ChannelPost
            key={index}
            item={item}
            grouped={place.joinsPrev}
            hasNext={place.joinsNext}
            enter={index >= settled.current}
            other={other}
            shell={placed.has(index) ? { chatId, command: placed.get(index)!.action } : shellOnRow(item, shell) ? shell : null}
            captainName={captainName}
            onOpenTeammate={onOpenTeammate}
            onAnswer={onAnswer}
            onShell={placed.has(index) ? answer(placed.get(index)!) : onShell}
          />,
        ];
      })}
      {loose.map((row) => (
        <div key={row.id} className={`channel-bubble channel-card mt-3.5 ${TEXT}`}>
          <div className="mb-1 flex items-baseline gap-2">
            <span className="truncate text-[12px] font-medium">{row.who || captainName}</span>
            <Status status="needs you" />
          </div>
          <ShellActions command={row.action} chatId={chatId} onShell={answer(row)} showCommand />
        </div>
      ))}
      {shell && !attached ? (
        <div className={`channel-bubble channel-card mt-3.5 ${TEXT}`}>
          <ShellActions command={shell.command} chatId={shell.chatId} onShell={onShell} showCommand />
        </div>
      ) : null}
      {homeless && !empty ? (
        <div className={`channel-bubble channel-card mt-3.5 grid justify-items-start gap-2 ${TEXT}`}>
          <p className="m-0">This captain has no project yet. Choose one before you message it.</p>
          {chooseProject}
        </div>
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

function Divider({ at }: { at: string }) {
  const { day, time } = feedTimeLabel(at);
  return (
    <p className="channel-mark m-0 mt-7 mb-3.5 text-center text-[12px] leading-4 text-muted/80 first:mt-0">
      <time dateTime={at} title={new Date(at).toLocaleString()}>
        {day ? <span className="mr-1.5 font-medium text-muted">{day}</span> : null}
        {time}
      </time>
    </p>
  );
}

function ChannelPost({
  item,
  grouped,
  hasNext,
  enter,
  other,
  shell,
  captainName,
  onOpenTeammate,
  onAnswer,
  onShell,
}: {
  item: Exclude<Row, { kind: "note" }>;
  grouped: boolean;
  hasNext: boolean;
  enter: boolean;
  /** The captain behind a handoff, when they have a profile. */
  other?: CaptainProfile;
  shell: ShellWait | null;
  captainName: string;
  onOpenTeammate: (id: string) => void;
  onAnswer: (text: string) => void;
  onShell: ShellAnswer;
}) {
  const openId = item.kind === "teammate" ? item.id : "";
  const mine = item.kind === "user";
  const name = item.kind === "user" ? "You" : item.kind === "captain" ? captainName : item.name;
  const status = item.kind === "handoff" ? (item.id ? "handed this over" : "reported back") : item.kind === "teammate" && item.status !== "done" ? item.status : "";
  const at = item.at?.trim() ?? "";
  const time = at ? formatMessageTime(at) : "";
  const options = item.kind === "captain" ? item.options : [];
  const named = item.kind === "teammate" || item.kind === "handoff";
  const card = options.length > 0 || Boolean(shell);
  const label = named && !grouped ? (
    <>
      {other ? <Face profile={other} size="size-[18px]" /> : <Avatar name={name} />}
      <span className="truncate text-[12px] font-medium text-ink/85">{name}</span>
      {status ? <Status status={status} /> : null}
    </>
  ) : null;
  return (
    <div
      role="group"
      aria-label={name}
      className={`flex flex-col ${mine ? "items-end" : "items-start"} ${grouped ? "mt-1" : "mt-3.5 first:mt-0"} ${enter ? "channel-enter" : ""}`}
    >
      {label ? (
        openId ? (
          <button
            type="button"
            title={`Open ${name}`}
            onClick={() => onOpenTeammate(openId)}
            className={`-ml-1 mb-1 flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full py-0.5 pr-2 pl-2.5 text-muted hover:bg-wash ${focusRing}`}
          >
            {label}
            <Symbol name="chevron.right" className="size-2.5 shrink-0 opacity-60" />
          </button>
        ) : (
          <div className="mb-1 flex max-w-full min-w-0 items-center gap-1.5 px-1.5 py-0.5">{label}</div>
        )
      ) : null}
      <div className={`channel-post group/post flex w-full items-end ${mine ? "flex-row-reverse" : ""}`}>
        <div
          className={`channel-bubble min-w-0 ${TEXT} ${card ? "channel-card" : ""} ${openId ? focusRing : ""}`}
          data-mine={mine ? "" : undefined}
          data-prev={grouped ? "" : undefined}
          data-next={hasNext ? "" : undefined}
          role={openId ? "button" : undefined}
          tabIndex={openId ? 0 : undefined}
          onClick={openId ? () => onOpenTeammate(openId) : undefined}
          onKeyDown={
            openId
              ? (event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onOpenTeammate(openId);
                }
              : undefined
          }
        >
          {item.kind === "user" ? (
            <p className="m-0 whitespace-pre-wrap">
              <PlainLinks text={item.text} />
            </p>
          ) : item.kind === "teammate" ? (
            <Report text={item.text} />
          ) : (
            <ChatMarkdown text={item.text} live={item.live} className={`${TEXT} text-ink`} />
          )}
          {options.length ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {options.map((option) => (
                <button key={option} type="button" onClick={() => onAnswer(option)} className={`channel-pill text-[12px] ${focusRing}`}>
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
        {item.live ? null : <PostActions text={item.text} at={at} time={time} flip={mine} />}
      </div>
    </div>
  );
}

/** Time and copy in the gutter beside a bubble, shown on hover. */
function PostActions({ text, at, time, flip }: { text: string; at: string; time: string; flip: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <div
      className={`mb-0.5 flex w-0 shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover/post:opacity-100 focus-within:opacity-100 motion-reduce:transition-none ${flip ? "mr-1 flex-row-reverse" : "ml-1"}`}
    >
      <button
        type="button"
        aria-label={copied ? "Copied" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
        className={`flex size-7 cursor-pointer items-center justify-center shrink-0 rounded-[8px] text-muted hover:bg-wash hover:text-ink ${focusRing}`}
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} className="size-3.5" />
      </button>
      {time ? <Stamp at={at} time={time} /> : null}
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
      <ChatMarkdown text={shown} className={`${TEXT} text-ink`} />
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
    <time dateTime={at} title={new Date(at).toLocaleString()} className={`shrink-0 text-[11px] leading-none whitespace-nowrap tabular-nums text-muted/70 ${className}`}>
      {time}
    </time>
  );
}

function Avatar({ name }: { name: string }) {
  const role = name.trim().toLowerCase();
  const tone =
    role === "scout" ? "bg-ok/20 text-ok" : role === "builder" ? "bg-warn/20 text-warn" : role === "reviewer" ? "bg-accent/20 text-accent" : "bg-wash-strong text-ink";
  return (
    <span aria-hidden className={`flex size-[18px] shrink-0 items-center justify-center rounded-full text-[11px] leading-none font-semibold ${tone}`}>
      {name.trim().slice(0, 1).toUpperCase() || "T"}
    </span>
  );
}

function Status({ status }: { status: Exclude<ChannelStatus, "done"> | string }) {
  const tone = status === "needs you" ? "text-warn" : status === "stopped" ? "text-err" : "text-muted";
  const dot = status === "working" ? "bg-ok" : status === "needs you" ? "bg-warn" : status === "stopped" ? "bg-err" : "";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-[11px] ${tone}`}>
      {dot ? <span className={`size-1.5 rounded-full ${dot}`} aria-hidden /> : null}
      {status}
    </span>
  );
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
    <div className="mt-2.5 first:mt-0" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      {showCommand ? (
        <pre className="m-0 mb-3 overflow-auto px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-ink/80">
          {command}
        </pre>
      ) : null}
      <div className="flex gap-1.5">
        <button type="button" data-solid="" className={`channel-pill text-[12px] ${focusRing}`} onClick={() => onShell(true, chatId)}>
          Approve
        </button>
        <button type="button" className={`channel-pill text-[12px] ${focusRing}`} onClick={() => onShell(false, chatId)}>
          Skip
        </button>
      </div>
    </div>
  );
}
