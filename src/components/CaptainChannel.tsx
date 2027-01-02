import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useCaptainApprovals, useCaptainLive, useCaptainRow, useCaptainSelect, useShared } from "../hooks/useCaptainSelect";
import { useCaptainUnread } from "../hooks/useCaptainUnread";
import { useChildClosed } from "../hooks/useChildCaptain";
import { useFeedLiveStore } from "../hooks/useFeedLive";
import { useFeedWindow } from "../hooks/useFeedWindow";
import { useCaptainMacroScope, useMacroSelect } from "../hooks/useMacros";
import { useStableCallback } from "../hooks/useStableCallback";
import { isSameProject } from "../lib/all-projects.ts";
import type { ChatMessage } from "../lib/chat-types.ts";
import { captainActivityLabel, focusCaptainPanel } from "../lib/captain.ts";
import { captainAvatarColor, captainBubbleFill } from "../lib/captain-avatar.ts";
import { feedSlots, feedTimeLabel, firstArrival } from "../lib/captain-feed.ts";
import { quotedRow, quoteNeedle } from "../lib/captain-feed-window.ts";
import { plainPreview, QUEUED_STATUS } from "../lib/captain-member.ts";
import { openAskKey } from "../lib/captain-corner.ts";
import { currentPlan, planInPlay, planView, type PlanView } from "../lib/captain-progress.ts";
import { focusComposer, setReplyQuote } from "../lib/captain-reply.ts";
import { captainRetry, type CaptainRetry } from "../lib/captain-retry.ts";
import { shareFeed, shareFeedItems, shareMap } from "../lib/captain-share.ts";
import { isLive, macroApproval } from "../lib/captain-macros.ts";
import { linkCaptain, onMountFeedRow } from "../lib/captain-link.ts";
import { sharedFeed, starters, withLiveRuns, withMacroRuns, type MacroAnchor, type Feed, type FeedItem, type FeedSteps, type Quote } from "../lib/captain-timeline.ts";
import { chatScrollerFor } from "../lib/chat-scroller.ts";
import { captainCan, type CaptainApproval, type CaptainDetail } from "../lib/captain-settings.ts";
import { answerCaptainApproval, captainError, captainOverview, messageCaptainMember, retryCaptain } from "../lib/captain-store.ts";
import {
  isGlobalCaptainHome,
  loadCaptainProfiles,
  subscribeCaptainProfiles,
  type CaptainProfile,
} from "../lib/captain-profile.ts";
import { peekComposerDraft } from "../lib/composer-draft.ts";
import { setCaptainSettingsOpen } from "../lib/create-captain.ts";
import { isProviderRetryStatus } from "../lib/turn.ts";
import { useMainSlice } from "../views/main/context";
import { CaptainAvatar } from "./CaptainAvatar";
import { useCaptainDetail } from "./CaptainSettingsPanels";
import { Chevron, FEED_TEXT as TEXT, FeedBlock, FeedCtx, FeedLiveCtx, Panel, Pill, useEntrance, useFeed, useOpenCaptain, type FeedContext, type FeedLive } from "./captain/FeedBits";
import { ChildBrief, ChildClosed } from "./captain/ChildBrief";
import { ChildCard } from "./captain/ChildCard";
import { ChildHeader } from "./captain/ChildHeader";
import { EventRow, QuestionCard, QuickReplies, StepsBody, StepsRow } from "./captain/FeedRows";
import { FindingsRequestCard } from "./captain/FindingsRequestCard";
import { MacroFeedCard } from "./captain/MacroCards";
import { MacroLauncher } from "./captain/MacroList";
import { PlanCard } from "./captain/PlanCard";
import { ProgressWidget } from "./captain/ProgressWidget";
import { DataCard } from "./captain/ResultCards";
import { shellFor, TeamCard } from "./captain/TeamCard";
import { ChatMarkdown, PlainLinks, useWorkspaceFileLinks } from "./ChatMarkdown";
import { PromptImages } from "./PromptImages";
import { StepElapsed } from "./RunningElapsed";
import { Symbol } from "./Symbol";
import { formatFullStamp, formatMessageTime } from "../lib/relative-time.ts";
import { Button } from "./ui/button";
import { focusRing } from "./ui/styles";

type ShellWait = { chatId: string; command: string };
type ShellAnswer = (approved: boolean, chatId: string) => void;
/** Gap between posts that land together. */
const STAGGER_MS = 90;
/** Longer posts grow less, so their far edge stays calm. */
const TALL_POST = 280;
const FIELDS = [] as const;
const ACTIONS = ["setChatDraft", "openSidebarChat"] as const;

/** The saved look of one captain, with defaults for captains made before profiles. */
export function useCaptainProfile(chatId: string, title = "", home = ""): CaptainProfile {
  const find = () => loadCaptainProfiles().find((row) => row.id === chatId);
  const saved = useSyncExternalStore(subscribeCaptainProfiles, find, find);
  return useMemo<CaptainProfile>(
    () =>
      saved ?? {
        id: chatId,
        name: title.trim() || "Captain",
        project: home && !isGlobalCaptainHome(home) ? home : "",
        avatar: "wave",
        color: "blue",
        seed: 0,
      },
    [saved, chatId, title, home],
  );
}

function profileName(profile: CaptainProfile): string {
  return profile.name.trim() || "Captain";
}

const Face = memo(function Face({ profile, size, still = true }: { profile: CaptainProfile; size: string; still?: boolean }) {
  return (
    <CaptainAvatar
      still={still}
      color={profile.color}
      seed={profile.seed}
      className={`${size} shrink-0 [image-rendering:pixelated]`}
    />
  );
});

/** Floating name above the feed. Opens this captain's settings. */
export const CaptainHeader = memo(function CaptainHeader({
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
  /** No MCP or Skills entries share this row. */
  tight?: boolean;
}) {
  const stored = useCaptainRow(chatId);
  const profile = useCaptainProfile(chatId, title, stored?.home || home);
  const staffed = useCaptainSelect((board) => board.members.some((row) => row.captain_id === chatId));
  const busy = running || Boolean(stored?.busy) || staffed;
  const waiting = useCaptainSelect((board) => board.approvals.some((row) => row.captain_id === chatId));
  const name = (
      <button
        type="button"
        title="Captain settings"
        onClick={() => setCaptainSettingsOpen({ ...profile })}
        className={`channel-header pointer-events-auto flex h-8 max-w-[18rem] min-w-0 cursor-pointer items-center gap-2 rounded-full pr-3.5 pl-1.5 text-[13px] font-medium text-ink transition-colors ${focusRing}`}
      >
        <span className="relative flex shrink-0">
          <Face profile={profile} size="size-6" still={!busy} />
          {waiting || busy ? (
            <span
              className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-canvas ${waiting ? "bg-warn" : "bg-ok"}`}
              aria-hidden
            />
          ) : null}
        </span>
        <span className="truncate">{profileName(profile)}</span>
      </button>
  );
  return (
    <div className={`channel-header-row pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-center gap-1.5 pt-1.5 ${tight ? "px-6" : "px-[min(6rem,15%)]"}`}>
      {stored?.child ? <ChildHeader chatId={chatId}>{name}</ChildHeader> : name}
      {stored && !stored.child ? <MacroLauncher id={chatId} home={stored.home || home} /> : null}
    </div>
  );
});

/** What the captain is doing, under the last message. */
export const CaptainWorking = memo(function CaptainWorking({
  chatId,
  label,
  startedAt = 0,
  stepAt = 0,
  steps = null,
  onStop,
}: {
  chatId: string;
  /** Empty when the captain is only waiting on the reader. */
  label: string;
  startedAt?: number;
  stepAt?: number;
  /** What this turn has done so far. */
  steps?: FeedSteps | null;
  onStop?: () => void;
}) {
  const profile = useCaptainProfile(chatId);
  const [open, setOpen] = useState(false);
  const down = label ? isProviderRetryStatus(label) : false;
  const words = <span className={`min-w-0 truncate ${down ? "text-warn" : "channel-working"}`}>{label}</span>;
  return (
    <div className="channel-enter mt-3.5 text-[12px]">
      <div className="flex min-h-7 items-center gap-2.5" aria-live="polite">
        {label ? (
          <>
            <Face profile={profile} size="size-7" still={false} />
            {steps ? (
              <button type="button" aria-expanded={open} title="Show steps" onClick={() => setOpen(!open)} className={`flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] text-left ${focusRing}`}>
                {words}
                {steps.count ? <span className="shrink-0 text-[11px] text-muted/70 tabular-nums">{steps.count} {steps.count === 1 ? "step" : "steps"}</span> : null}
                <Chevron open={open} className="text-muted/70" />
              </button>
            ) : (
              words
            )}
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
      {open && steps && label ? (
        <div className="pl-0.5">
          <StepsBody id={`${chatId}:live`} steps={steps} />
        </div>
      ) : null}
    </div>
  );
});

export function captainWorkingLabel(profile: CaptainProfile, label: string, writing = false): string {
  return captainActivityLabel(profileName(profile), label, writing);
}

export function useCaptainFeed(messages: ChatMessage[], given?: Feed): Feed {
  const held = useRef<Feed>(undefined);
  return useMemo(() => (held.current = shareFeed(held.current, given ?? sharedFeed(messages))), [given, messages]);
}

const sharePlans = (prev: Map<string, PlanView>, next: Map<string, PlanView>) => shareMap(prev, next);

export const CaptainChannel = memo(function CaptainChannel({
  messages,
  feed: given,
  shell = null,
  chatId = "",
  title = "",
  home = "",
  running = false,
  onOpenTeammate,
  onAnswer,
  onShell,
}: {
  /** Only finished messages. A reply still being written waits for its place here. */
  messages: ChatMessage[];
  feed?: Feed;
  shell?: ShellWait | null;
  chatId?: string;
  /** Name for a captain without a saved profile. */
  title?: string;
  /** Where this captain's conversation is stored. */
  home?: string;
  running?: boolean;
  onOpenTeammate: (id: string) => void;
  onAnswer: (text: string) => void;
  onShell: ShellAnswer;
}) {
  const profiles = useSyncExternalStore(subscribeCaptainProfiles, loadCaptainProfiles, loadCaptainProfiles);
  const profile = useCaptainProfile(chatId, title);
  const captainName = profileName(profile);
  const tint = `rgb(${captainBubbleFill(captainAvatarColor(profile.color)).join(" ")})`;
  const stored = useCaptainRow(chatId);
  const where = stored?.home || home;
  const homeless = isGlobalCaptainHome(where);
  const busy = running || Boolean(stored?.busy);
  const live = useCaptainLive(chatId);
  // Status text changes often and moves no card or plan.
  const crew = useShared(useMemo(() => live.map(({ id, name, role, status, started_at }) => ({ id, name, role, started_at, status: status === QUEUED_STATUS ? status : "" })), [live]));
  const waiting = useCaptainApprovals(chatId);

  const built = useCaptainFeed(messages, given);
  const macroScope = useShared(useCaptainMacroScope(chatId, where));
  // Only what places cards, so live output doesn't redraw the feed.
  const macroRuns = useShared(
    useMacroSelect(macroScope, (board) => board.runs).map(({ id, name, status, started_by, captain_id, started_at }): MacroAnchor => ({ id, name, status, started_by, captain_id, started_at })),
  );
  const items = useShared(useMemo(() => withLiveRuns(withMacroRuns(built.items, macroRuns, chatId), crew), [built.items, macroRuns, chatId, crew]), shareFeedItems);
  const feed = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (chatId ? linkCaptain(chatId, { messages, feed: built, running, root: () => feed.current }) : undefined), [chatId, messages, built, running]);
  const { start, mount } = useFeedWindow(chatId, items, feed);
  const mountRow = useStableCallback((key: string) => mount(items.findIndex((item) => item.key === key)));
  useLayoutEffect(() => (feed.current ? onMountFeedRow(feed.current, mountRow) : undefined), [mountRow]);
  const mountQuoted = useStableCallback((from: string, quote: Quote) => {
    const here = items.findIndex((item) => item.key === from);
    mount(quotedRow(items, Math.min(here, start), quote.text));
  });
  // Only posts that arrive while the feed is open pop in.
  const seen = useRef({ items, from: -1 });
  if (seen.current.items !== items) seen.current = { items, from: firstArrival(seen.current.items, items) };
  const arrivals = seen.current;
  const delayOf = (index: number) => (arrivals.from >= 0 && index >= arrivals.from ? (index - arrivals.from) * STAGGER_MS : -1);
  useLayoutEffect(() => {
    if (arrivals.from < 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    chatScrollerFor(feed.current?.closest<HTMLElement>(".chat-scroll"))?.glideToEnd();
  }, [arrivals]);
  const unread = useCaptainUnread(chatId, messages, built.items);
  const closed = useChildClosed(chatId, messages);
  const layout = useMemo(() => feedSlots(items), [items]);

  const index = useMemo(() => {
    const byName = new Map<string, string>();
    const cards = new Map<string, string>();
    const signals = new Map<string, string>();
    const housed = new Set<string>();
    for (const item of items) {
      if (item.kind !== "team") continue;
      for (const run of item.runs) {
        if (!run.id) continue;
        byName.set(run.name.toLowerCase(), run.id);
        cards.set(run.id, item.key);
        signals.set(run.id, `${run.key}|${run.started}|${run.report ? 1 : 0}|${run.notes.length}|${run.decisions.length}`);
        if (!run.report && !run.later) housed.add(run.id);
      }
    }
    return { byName, signals, housed, cards };
  }, [items]);
  const { housed } = index;
  const byName = useShared(index.byName, shareMap);
  const signals = useShared(index.signals, shareMap);
  const cards = useShared(index.cards, shareMap);
  const loose = waiting.filter((row) => (!row.member_id || !housed.has(row.member_id)) && !macroRuns.some((run) => run.captain_id === chatId && macroApproval(run, [row])));
  const attached = shell ? items.some((item) => item.kind === "team" && item.runs.some((run) => shellFor(run, shell))) : false;

  const hasEvents = useMemo(() => built.items.some((item) => item.kind === "event" && (item.event.type === "memory" || item.event.type === "routine")), [built.items]);
  const needsDetail = Boolean(stored) && !homeless && hasEvents;
  const detail = useShared(useCaptainDetail(needsDetail ? chatId : "", where, title, true).detail);

  const { setChatDraft, openSidebarChat } = useMainSlice(FIELDS, ACTIONS);
  const links = useWorkspaceFileLinks();
  const send = useStableCallback((text: string) => onAnswer(text));
  const openMember = useStableCallback((id: string) => onOpenTeammate(id));
  const answerShell = useStableCallback((approved: boolean, id: string) => onShell(approved, id));
  const openSettings = useStableCallback(() => setCaptainSettingsOpen({ ...profile }));
  const openMacros = useStableCallback(() => setCaptainSettingsOpen({ ...profile, project: profile.project || where, tab: "macros" }));
  const openFile = useStableCallback((path: string) => links.onOpenFile?.(path));
  const compose = useStableCallback((text: string) => {
    const draft = peekComposerDraft(chatId) ?? "";
    if (text) setChatDraft(chatId, draft.trim() ? `${draft.trimEnd()}\n${text}` : text);
    focusComposer(chatId);
  });
  const reply = useStableCallback((quote: Quote) => {
    setReplyQuote(chatId, quote);
    focusComposer(chatId);
  });
  const openCaptain = useStableCallback((id: string, name: string) => {
    const row = captainOverview().captains.find((c) => (id ? c.id === id : c.name.trim().toLowerCase() === name.trim().toLowerCase()));
    return row?.home ? () => void openSidebarChat(row.home, row.id) : undefined;
  });

  const canTalk = Boolean(chatId) && !homeless;
  const direct = canTalk && captainCan(stored, "member_message");
  const files = Boolean(links.onOpenFile && links.workspace && isSameProject(links.workspace, where));
  const managed = Boolean(where) && !homeless;
  const reportsStand = stored?.settings.max_followups === 0;
  const remote = Boolean(stored?.remote);
  const context = useMemo<FeedContext>(
    () => ({
      chatId,
      home: where,
      captain: captainName,
      remote,
      reportsStand,
      send: canTalk && !built.asking ? send : undefined,
      reply: canTalk && !built.asking ? reply : undefined,
      compose: canTalk ? compose : undefined,
      messageMember: direct ? (id, text) => messageCaptainMember(chatId, id, text, where) : undefined,
      openMember,
      openFile: files ? openFile : undefined,
      openPanel: managed ? (view) => focusCaptainPanel(chatId, view) : undefined,
      openSettings,
      openMacros: managed ? openMacros : undefined,
      openCaptain,
      answerShell,
    }),
    [chatId, where, captainName, remote, reportsStand, canTalk, built.asking, direct, files, managed],
  );
  const memberNamed = useMemo(() => (name: string) => byName.get(name.trim().toLowerCase()) ?? "", [byName]);
  const cardOf = useMemo(() => (id: string) => cards.get(id) ?? "", [cards]);
  const now = useMemo<FeedLive>(
    () => ({ busy, live, approvals: waiting, shell, signals, memberNamed, cardOf }),
    // `shell` is rebuilt by callers on every render.
    [busy, live, waiting, shell?.chatId, shell?.command, signals, memberNamed, cardOf],
  );
  const liveStore = useFeedLiveStore(now);

  const shellId = shell?.chatId ?? "";
  const macroLive = macroRuns.some((run) => run.captain_id === chatId && isLive(run));
  const plans = useMemo(() => {
    const current = currentPlan(items);
    const inPlay = Boolean(current && planInPlay(items, current, crew));
    const now = { busy: busy || macroLive, live: crew, waiting: [...waiting.map((row) => row.member_id), shellId].filter(Boolean) };
    const views = new Map<string, PlanView>();
    for (const item of items) if (item.kind === "plan") views.set(item.key, planView(items, item, now, item === current && inPlay));
    return { views, current: current?.key ?? "", pinned: current && inPlay ? current.key : "" };
  }, [items, crew, busy, macroLive, waiting, shellId]);
  const planViews = useShared(plans.views, sharePlans);
  const pinned = plans.pinned ? (planViews.get(plans.pinned) ?? null) : null;
  const askKey = useMemo(() => (built.asking ? openAskKey(built.items) : ""), [built.asking, built.items]);

  const answer = (row: CaptainApproval) => (approved: boolean) => {
    void answerCaptainApproval(row, approved).catch(() => undefined);
  };
  const empty = items.length === 0 && !loose.length && !shell;
  const chooseProject = (
    <Button variant="primary" size="sm" onClick={() => setCaptainSettingsOpen({ ...profile, project: "" })}>
      Choose a project
    </Button>
  );
  const job = stored?.settings.job.trim() ?? "";
  const retry = useShared(useMemo(() => captainRetry(messages), [messages]));
  const replays = captainCan(stored, "retry");
  const runRetry = useStableCallback(async (again: CaptainRetry) => {
    if (again.auto && replays) await retryCaptain(chatId, again.auto, where);
    else onAnswer(again.text);
  });

  return (
    <FeedCtx.Provider value={context}>
      <FeedLiveCtx.Provider value={liveStore}>
      <div ref={feed} className="channel-feed @container flex flex-col" style={{ "--bubble-mine": tint } as CSSProperties}>
        {empty && stored?.child ? (
          <ChildBrief item={{ kind: "brief", key: "brief", row: 0, last: 0, id: stored.child.parent_captain_id, name: "Another captain", text: job }} />
        ) : empty ? (
          <div className={`flex flex-col items-center gap-3 pb-8 text-center ${homeless ? "pt-[22vh]" : "pt-[14vh]"}`}>
            <Face profile={profile} size="size-16" still={homeless} />
            <p className="m-0 text-[15px] font-semibold text-ink">{captainName}</p>
            <p className="m-0 -mt-2 line-clamp-3 max-w-[26rem] text-[13px] leading-relaxed text-muted">
              {homeless ? "This captain has no project yet. Choose one before you message it." : job || "Give me a goal. I'll plan it, bring in a team, and keep you posted here."}
            </p>
            {homeless ? chooseProject : null}
            {!homeless && canTalk && !busy ? <Starters job={job} /> : null}
          </div>
        ) : null}
        {(start ? items.slice(start) : items).map((item, i) => {
          const index = start + i;
          const place = layout[index];
          const delay = delayOf(index);
          const fresh = item.key === unread;
          const nextFresh = Boolean(unread) && items[index + 1]?.key === unread;
          return (
            <Fragment key={item.key}>
              {place.at ? <Divider at={place.at} {...feedTimeLabel(place.at)} delay={delay} /> : null}
              {fresh ? <UnreadMark /> : null}
              <FeedRow
                item={item}
                grouped={place.joinsPrev && !fresh}
                hasNext={place.joinsNext && !nextFresh}
                delay={delay}
                other={item.kind === "handoff" ? profiles.find((row) => (item.id ? row.id === item.id : row.name.trim() === item.name)) : undefined}
                retry={item.kind === "captain" && item.failed && index === items.length - 1 && !busy ? retry : null}
                onRetry={runRetry}
                onAnswer={send}
                onQuote={mountQuoted}
                detail={item.kind === "event" && (item.event.type === "memory" || item.event.type === "routine") ? detail : null}
                view={item.kind === "plan" ? planViews.get(item.key) : undefined}
                current={item.kind === "plan" && plans.current === item.key}
              />
            </Fragment>
          );
        })}
        {built.trailing && !busy ? (
          <FeedBlock delay={-1} className="mt-2.5">
            <StepsRow id={`${chatId}:tail`} steps={built.trailing} />
          </FeedBlock>
        ) : null}
        {!busy && !built.trailing ? <QuickReplies key={items[items.length - 1]?.key} replies={built.replies} /> : null}
        {loose.map((row) => (
          <div key={row.id} className={`channel-bubble channel-card mt-3.5 ${TEXT}`}>
            <div className="mb-1 flex items-baseline gap-2">
              <span className="truncate text-[12px] font-medium">{row.who || captainName}</span>
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-warn">
                <span className="size-1.5 rounded-full bg-warn" aria-hidden />
                needs you
              </span>
            </div>
            <ShellActions command={row.action} chatId={chatId} onShell={answer(row)} />
          </div>
        ))}
        {shell && !attached ? (
          <div className={`channel-bubble channel-card mt-3.5 ${TEXT}`}>
            <ShellActions command={shell.command} chatId={shell.chatId} onShell={onShell} />
          </div>
        ) : null}
        {closed ? <ChildClosed chatId={chatId} /> : null}
        {homeless && !empty ? (
          <div className={`channel-bubble channel-card mt-3.5 grid justify-items-start gap-2 ${TEXT}`}>
            <p className="m-0">This captain has no project yet. Choose one before you message it.</p>
            {chooseProject}
          </div>
        ) : null}
      </div>
      <ProgressWidget feedRef={feed} view={pinned} asking={built.asking} askKey={askKey} macros={macroScope} />
      </FeedLiveCtx.Provider>
    </FeedCtx.Provider>
  );
});

function Starters({ job }: { job: string }) {
  const { send, compose } = useFeed();
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (!sent) return;
    const id = window.setTimeout(() => setSent(false), 5000);
    return () => window.clearTimeout(id);
  }, [sent]);
  return (
    <div className="mt-4 grid w-full max-w-[30rem] grid-cols-1 gap-1.5 @md:grid-cols-2">
      {starters(job).map((row, i) => (
        <button
          key={row.label}
          type="button"
          disabled={sent}
          onClick={() => {
            if (row.draft) return compose?.(row.text);
            setSent(true);
            send?.(row.text);
          }}
          className={`channel-panel channel-starter flex min-h-11 cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-left text-[13px] text-ink/85 disabled:opacity-50 ${i === 0 ? "@md:col-span-2" : ""} ${focusRing}`}
        >
          <Symbol name={row.icon} className="size-3.5 shrink-0 text-muted" />
          {row.label}
        </button>
      ))}
    </div>
  );
}

const FeedRow = memo(function FeedRow({
  item,
  grouped,
  hasNext,
  delay,
  other,
  retry,
  onRetry,
  onAnswer,
  onQuote,
  detail,
  view,
  current,
}: {
  item: FeedItem;
  grouped: boolean;
  hasNext: boolean;
  delay: number;
  other?: CaptainProfile;
  retry: CaptainRetry | null;
  onRetry: (retry: CaptainRetry) => Promise<void>;
  onAnswer: (text: string) => void;
  onQuote: QuoteJump;
  detail: CaptainDetail | null;
  view?: PlanView;
  current: boolean;
}) {
  switch (item.kind) {
    case "note":
      return <Note text={item.text} detail={item.detail} at={item.at ?? ""} delay={delay} />;
    case "steps":
      return (
        <FeedBlock id={item.key} delay={delay} className="mt-2.5 -mb-1">
          <StepsRow id={item.key} steps={item.steps} />
        </FeedBlock>
      );
    case "event":
      return (
        <FeedBlock id={item.key} delay={delay} className="mt-2">
          <EventRow event={item.event} detail={detail} />
        </FeedBlock>
      );
    case "plan":
      return (
        <FeedBlock id={item.key} delay={delay} label={`Plan: ${item.plan.title}`}>
          <PlanCard plan={item.plan} view={view} current={current} />
        </FeedBlock>
      );
    case "card":
      return (
        <FeedBlock id={item.key} delay={delay} label={item.card.title}>
          <DataCard id={item.key} card={item.card} after={item.after} />
        </FeedBlock>
      );
    case "team":
      return (
        <FeedBlock id={item.key} delay={delay}>
          <TeamCard runs={item.runs} />
        </FeedBlock>
      );
    case "child":
      return (
        <FeedBlock id={item.key} delay={delay} label={`Child captain ${item.name}`}>
          <ChildCard item={item} />
        </FeedBlock>
      );
    case "macro":
      return (
        <FeedBlock id={item.key} delay={delay} label={`${item.what === "run" ? "Macro" : "Proposed macro"}: ${item.name}`}>
          <MacroFeedCard what={item.what} id={item.id} name={item.name} />
        </FeedBlock>
      );
    case "brief":
      return (
        <FeedBlock id={item.key} delay={delay} label={`Started by ${item.name}`}>
          <ChildBrief item={item} />
        </FeedBlock>
      );
    case "captain":
      if (item.ask) {
        return (
          <FeedBlock id={item.key} delay={delay} label="Question" className="mt-3.5 max-w-[34rem]">
            <QuestionCard ask={item.ask} onAnswer={onAnswer} />
          </FeedBlock>
        );
      }
      if (item.failed) {
        return (
          <FeedBlock id={item.key} delay={delay} className="mt-3.5">
            <Failed text={item.text} retry={retry} onRetry={onRetry} />
          </FeedBlock>
        );
      }
      return <ChannelPost item={item} grouped={grouped} hasNext={hasNext} delay={delay} />;
    default:
      return <ChannelPost item={item} grouped={grouped} hasNext={hasNext} delay={delay} other={other} onQuote={onQuote} />;
  }
});

function Failed({ text, retry, onRetry }: { text: string; retry: CaptainRetry | null; onRetry: (retry: CaptainRetry) => Promise<void> }) {
  const { send } = useFeed();
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState("");
  // A replay starts a moment later. Offer the button again if nothing came of it.
  useEffect(() => {
    if (!sent) return;
    const id = window.setTimeout(() => setSent(false), 8000);
    return () => window.clearTimeout(id);
  }, [sent]);
  return (
    <Panel tone="err" className="flex items-start gap-2.5 px-3.5 py-3">
      <Symbol name="exclamationmark.triangle" className="mt-[3px] size-3.5 shrink-0 text-err" />
      <div className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <p className="m-0 text-ink/85">{text}</p>
        {problem ? <p className="m-0 mt-1 text-[12px] text-err">Couldn't retry: {problem}</p> : null}
      </div>
      {retry && send ? (
        <Pill
          icon="arrow.clockwise"
          disabled={sent}
          title={retry.title}
          className="shrink-0"
          onClick={() => {
            setSent(true);
            setProblem("");
            onRetry(retry).catch((error) => {
              setSent(false);
              setProblem(captainError(error));
            });
          }}
        >
          Try again
        </Pill>
      ) : null}
    </Panel>
  );
}

function Note({ text, detail, at, delay }: { text: string; detail: string; at: string; delay: number }) {
  const entrance = useEntrance(delay, "channel-enter");
  const [open, setOpen] = useState(false);
  const line = (
    <>
      <Symbol name="clock" className="size-3 shrink-0" />
      <span>{text}</span>
      {at ? <Stamp at={at} time={formatMessageTime(at)} className="channel-note-time" /> : null}
    </>
  );
  return (
    <div style={entrance.style} className={`mt-4 mb-1 flex flex-col items-center text-center text-[12px] text-muted first:mt-0 ${entrance.className}`}>
      {detail ? (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-0.5 hover:bg-wash hover:text-ink ${focusRing}`}>
          {line}
        </button>
      ) : (
        <p className="m-0 flex items-center justify-center gap-1.5">{line}</p>
      )}
      {open ? <p className="channel-enter m-0 mt-1.5 max-w-md rounded-[10px] bg-ink/[0.05] px-3 py-2 text-left leading-relaxed whitespace-pre-wrap text-ink/75">{detail}</p> : null}
    </div>
  );
}

function UnreadMark() {
  return (
    <div role="separator" aria-label="New messages" className="mt-5 mb-3 flex items-center gap-3 text-[11px] font-medium text-accent first:mt-0">
      <span className="h-px flex-1 bg-accent/40" />
      New
      <span className="h-px flex-1 bg-accent/40" />
    </div>
  );
}

const Divider = memo(function Divider({ at, day, time, delay }: { at: string; day: string; time: string; delay: number }) {
  const entrance = useEntrance(delay, "channel-enter");
  return (
    <p style={entrance.style} className={`channel-mark m-0 mt-7 mb-3.5 text-center text-[12px] leading-4 text-muted/80 first:mt-0 ${entrance.className}`}>
      <time dateTime={at} title={formatFullStamp(at)}>
        {day ? <span className="mr-1.5 font-medium text-muted">{day}</span> : null}
        {time}
      </time>
    </p>
  );
});

/** Mounts older rows back to where a quote came from. */
type QuoteJump = (from: string, quote: Quote) => void;

/** Scrolls back to the message a quote came from. */
function jumpToQuote(from: HTMLElement, quote: Quote, mount?: QuoteJump) {
  const needle = quoteNeedle(quote.text);
  const root = from.closest(".channel-feed");
  const post = from.closest<HTMLElement>("[data-feed]")!;
  const find = () => {
    const rows = [...(root?.querySelectorAll<HTMLElement>("[data-feed]") ?? [])];
    return rows
      .slice(0, Math.max(0, rows.indexOf(post)))
      .reverse()
      .find((row) => (row.textContent ?? "").replace(/\s+/g, " ").toLowerCase().includes(needle));
  };
  let hit = find();
  if (!hit && mount) {
    mount(post.dataset.feed ?? "", quote);
    hit = find();
    const control = chatScrollerFor(root?.closest<HTMLElement>(".chat-scroll"));
    if (hit && control) {
      const view = root!.closest<HTMLElement>(".chat-scroll")!.clientHeight;
      control.reveal(hit, Math.max(0, (view - hit.offsetHeight) / 2));
      hit.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 700, easing: "ease-out" });
      return;
    }
  }
  if (!hit) return;
  hit.scrollIntoView({ behavior: "smooth", block: "center" });
  hit.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 700, easing: "ease-out" });
}

function ChannelPost({
  item,
  grouped,
  hasNext,
  delay,
  other,
  onQuote,
}: {
  onQuote?: QuoteJump;
  item: Extract<FeedItem, { kind: "user" | "captain" | "handoff" }>;
  grouped: boolean;
  hasNext: boolean;
  /** Wait before popping in. Negative for posts that were already here. */
  delay: number;
  /** The captain behind a handoff, when they have a profile. */
  other?: CaptainProfile;
}) {
  const { captain, reply } = useFeed();
  const entrance = useEntrance(delay, "channel-pop");
  const mine = item.kind === "user";
  const name = item.kind === "user" ? "You" : item.kind === "captain" ? captain : item.name;
  const at = item.at?.trim() ?? "";
  const time = at ? formatMessageTime(at) : "";
  const quote = item.kind === "user" ? item.quote : null;
  const images = item.kind === "user" ? item.images : [];
  const request = item.kind === "user" ? item.request : undefined;
  const visit = useOpenCaptain(item.kind === "handoff" ? item.id : "", name, item.kind === "handoff");
  const label =
    item.kind === "handoff" ? (
      <>
        {other ? (
          <Face profile={other} size="size-[18px]" />
        ) : (
          <span aria-hidden className="flex size-[18px] shrink-0 items-center justify-center rounded-full bg-wash-strong text-[11px] leading-none font-semibold text-ink">
            {name.trim().slice(0, 1).toUpperCase() || "C"}
          </span>
        )}
        <span className="truncate text-[12px] font-medium text-ink/85">{name}</span>
        <span className="shrink-0 text-[11px] text-muted">{item.id ? "handed this over" : "reported back"}</span>
      </>
    ) : null;
  return (
    <div
      role="group"
      aria-label={name}
      data-feed={item.key}
      style={entrance.style}
      data-mine={mine ? "" : undefined}
      data-tall={request || item.text.length > TALL_POST ? "" : undefined}
      className={`flex flex-col ${mine ? "items-end" : "items-start"} ${grouped ? "mt-1" : "mt-3.5 first:mt-0"} ${entrance.className}`}
    >
      {label ? (
        visit ? (
          <button type="button" title={`Open ${name}`} onClick={visit} className={`-ml-1 mb-1 flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-full py-0.5 pr-2 pl-2.5 text-muted hover:bg-wash ${focusRing}`}>
            {label}
            <Symbol name="chevron.right" className="size-2.5 shrink-0 opacity-60" />
          </button>
        ) : (
          <div className="mb-1 flex max-w-full min-w-0 items-center gap-1.5 px-1.5 py-0.5">{label}</div>
        )
      ) : null}
      {images.length ? (
        <div className="mb-1">
          <PromptImages images={images} />
        </div>
      ) : null}
      {item.text || quote ? (
        <div className={`channel-post group/post flex w-full items-end ${mine ? "flex-row-reverse" : ""}`}>
          {request ? <FindingsRequestCard request={request} /> : <div className={`channel-bubble min-w-0 ${TEXT}`} data-mine={mine ? "" : undefined} data-prev={grouped ? "" : undefined} data-next={hasNext ? "" : undefined}>
            {quote ? (
              <button
                type="button"
                title="Go to message"
                onClick={(event) => jumpToQuote(event.currentTarget, quote, onQuote)}
                className="mb-1.5 block w-full cursor-pointer rounded-[10px] border-l-2 border-white/60 bg-black/15 px-2.5 py-1.5 text-left text-[12px] leading-snug outline-none hover:bg-black/25 focus-visible:ring-2 focus-visible:ring-white/50"
              >
                <span className="block font-semibold">{quote.who}</span>
                <span className="line-clamp-2 opacity-85">{quote.text}</span>
              </button>
            ) : null}
            {mine ? (
              <p className="m-0 whitespace-pre-wrap">
                <PlainLinks text={item.text} />
              </p>
            ) : (
              <ChatMarkdown text={item.text} className={`${TEXT} text-ink`} />
            )}
          </div>}
          <PostActions text={item.text} at={at} time={time} flip={mine} onReply={!mine && reply ? () => reply({ who: name, text: plainPreview(item.text, 240) }) : undefined} />
        </div>
      ) : null}
    </div>
  );
}

const POST_ACTION = `flex size-7 cursor-pointer items-center justify-center shrink-0 rounded-[8px] text-muted hover:bg-wash hover:text-ink ${focusRing}`;

/** Time, reply, and copy in the gutter beside a bubble, shown on hover. */
function PostActions({ text, at, time, flip, onReply }: { text: string; at: string; time: string; flip: boolean; onReply?: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <div
      className={`mb-0.5 flex w-0 shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/post:opacity-100 focus-within:opacity-100 motion-reduce:transition-none ${flip ? "mr-1 flex-row-reverse" : "ml-1"}`}
    >
      {onReply ? (
        <button type="button" aria-label="Reply" title="Reply" onClick={onReply} className={POST_ACTION}>
          <Symbol name="arrow.turn.down.right" className="size-3.5 -scale-x-100" />
        </button>
      ) : null}
      <button
        type="button"
        aria-label={copied ? "Copied" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
        className={POST_ACTION}
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} className="size-3.5" />
      </button>
      {time ? <Stamp at={at} time={time} className="mx-1" /> : null}
    </div>
  );
}

const Stamp = memo(function Stamp({ at, time, className = "" }: { at: string; time: string; className?: string }) {
  return (
    <time dateTime={at} title={formatFullStamp(at)} className={`shrink-0 text-[11px] leading-none whitespace-nowrap tabular-nums text-muted/70 ${className}`}>
      {time}
    </time>
  );
});

function ShellActions({ command, chatId, onShell }: { command: string; chatId: string; onShell: ShellAnswer }) {
  return (
    <div className="mt-2.5 first:mt-0">
      <pre className="m-0 mb-3 overflow-auto px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-ink/80">{command}</pre>
      <div className="flex gap-1.5">
        <Pill solid onClick={() => onShell(true, chatId)}>
          Approve
        </Pill>
        <Pill onClick={() => onShell(false, chatId)}>Skip</Pill>
      </div>
    </div>
  );
}
