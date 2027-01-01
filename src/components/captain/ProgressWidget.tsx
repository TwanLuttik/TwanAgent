import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useMemberRuns } from "../../hooks/useCaptainMember";
import { memberActivity, QUEUED_STATUS } from "../../lib/captain-member";
import { looseMembers, STEP_NOTE, type PlanView, type StepState } from "../../lib/captain-progress";
import type { LiveCaptainMember } from "../../lib/captain-settings";
import { chatScrollerFor } from "../../lib/chat-scroller";
import { cn } from "../../lib/cn";
import { RunningElapsed } from "../RunningElapsed";
import { Symbol } from "../Symbol";
import { focusRing } from "../ui/styles";
import { Quiet, useFeed, useFeedLive } from "./FeedBits";
import { MemberMark } from "./MemberBits";
import { ContinuePlan, LiveSteps, PlanBar, StepGlyph } from "./PlanCard";

/** Under the MCP and Skills pills and clear of the captain's name, until those are measured. */
const TOP = 46;
const HEIGHT = 32;
/** Space between the pills above and this one. */
const GAP = 8;
/** Space between this pill and a feed that runs under it. */
const CLEAR = 16;
/** Least room between the feed and a pill that fits in the gutter beside it. */
const BESIDE = 8;
/** Where a captain feed starts, clear of the header. */
const FEED_TOP = 56;
/** Bridges the moment between a member finishing and the captain waking. */
const LINGER_MS = 5000;

function useLingering(on: boolean): boolean {
  const [held, setHeld] = useState(on);
  useEffect(() => {
    if (on) {
      setHeld(true);
      return;
    }
    const id = window.setTimeout(() => setHeld(false), LINGER_MS);
    return () => window.clearTimeout(id);
  }, [on]);
  return on || held;
}

/** Bottom edge of the pills in the top row. An open dock card doesn't count. */
function rowBottom(header: Element | null, docks: Element | null): number {
  let bottom = header?.getBoundingClientRect().bottom ?? 0;
  for (const dock of docks?.children ?? []) {
    const box = (dock.querySelector("button") ?? dock).getBoundingClientRect();
    if (box.height > 0) bottom = Math.max(bottom, box.bottom);
  }
  return bottom;
}

/**
 * Keeps the widget under the top row and makes room for it only while the feed runs beneath it.
 * Returns how far down a revealed row has to land.
 */
function usePlacement(scroller: HTMLElement | null, visible: boolean, feedRef: RefObject<HTMLDivElement | null>, rowRef: RefObject<HTMLDivElement | null>) {
  const landing = useRef(TOP + HEIGHT + CLEAR);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const feed = feedRef.current;
    const stage = scroller?.parentElement;
    const pill = row?.querySelector<HTMLElement>(".channel-progress");
    if (!visible || !scroller || !row || !feed || !stage || !pill) return;
    const column = feed.parentElement;
    const docks = stage.querySelector(":scope > div > [data-conversation-docks]");
    const release = () => {
      scroller.removeAttribute("data-pin-fade");
      scroller.style.removeProperty("--pin-clear");
      scroller.style.removeProperty("--pin-solid");
      if (column) column.style.paddingTop = "";
    };
    const place = () => {
      const frame = stage.getBoundingClientRect();
      if (frame.width <= 0) return;
      const header = stage.querySelector(":scope > .channel-header-row:not(.channel-progress-row)");
      const above = rowBottom(header, docks);
      const top = above ? Math.round(above - frame.top + GAP) : TOP;
      row.style.top = `${top}px`;
      const box = pill.getBoundingClientRect();
      const height = box.height || HEIGHT;
      if (box.left < feed.getBoundingClientRect().right + BESIDE) {
        landing.current = top + height + CLEAR;
        scroller.setAttribute("data-pin-fade", "");
        scroller.style.setProperty("--pin-clear", `${top + height / 2}px`);
        scroller.style.setProperty("--pin-solid", `${landing.current}px`);
        if (column) column.style.paddingTop = `${landing.current}px`;
      } else {
        release();
        landing.current = Math.max(FEED_TOP, (column && parseFloat(getComputedStyle(column).paddingTop)) || 0);
      }
    };
    place();
    const sizes = new ResizeObserver(place);
    for (const el of [scroller, pill, docks]) if (el) sizes.observe(el);
    // The inset slides without resizing anything, so check again once it changes and once it lands.
    const inset = new MutationObserver(place);
    if (docks?.parentElement) inset.observe(docks.parentElement, { attributes: true, attributeFilter: ["data-dock-inset"] });
    const landed = (event: TransitionEvent) => {
      if (event.target === row) place();
    };
    row.addEventListener("transitionend", landed);
    row.addEventListener("transitioncancel", landed);
    return () => {
      sizes.disconnect();
      inset.disconnect();
      row.removeEventListener("transitionend", landed);
      row.removeEventListener("transitioncancel", landed);
      release();
    };
  }, [scroller, visible, feedRef, rowRef]);
  return landing;
}

/** Progress of the work under way, pinned at the top right outside the feed's scroll. */
export const ProgressWidget = memo(function ProgressWidget({ feedRef, view, asking }: { feedRef: RefObject<HTMLDivElement | null>; view: PlanView | null; asking: boolean }) {
  const feed = useFeedLive();
  const active = Boolean(view?.moving) || feed.live.length > 0;
  const shown = useLingering(active) || (asking && Boolean(view));
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setScroller(feedRef.current?.closest<HTMLElement>(".chat-scroll") ?? null), [feedRef]);
  const visible = shown && (Boolean(view) || feed.live.length > 0);

  const rowRef = useRef<HTMLDivElement>(null);
  const landing = usePlacement(scroller, visible, feedRef, rowRef);

  if (!visible || !scroller?.parentElement) return null;
  const jump = (key: string) => {
    const row = [...(feedRef.current?.querySelectorAll<HTMLElement>("[data-feed]") ?? [])].find((el) => el.dataset.feed === key);
    if (!row) return;
    const gap = landing.current;
    const control = chatScrollerFor(scroller);
    if (control) control.reveal(row, gap);
    else scroller.scrollTo({ top: scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - gap, behavior: "smooth" });
  };
  return createPortal(
    <div
      ref={rowRef}
      className="channel-feed channel-header-row channel-progress-row @container pointer-events-none absolute inset-x-0 z-[9] flex justify-end px-4 transition-[padding] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
      style={{ top: TOP }}
    >
      <Widget view={view} asking={asking} onJump={jump} />
    </div>,
    scroller.parentElement,
  );
});

function Widget({ view, asking, onJump }: { view: PlanView | null; asking: boolean; onJump: (key: string) => void }) {
  const feed = useFeedLive();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      box.current?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  const close = () => setOpen(false);
  const loose = looseMembers(feed.live, view);
  const waiting = feed.approvals.length > 0 || Boolean(feed.shell) || asking;
  const state: StepState = waiting ? "waiting" : view && !view.moving ? "paused" : "working";
  const first = view?.now[0];
  const target = view?.key || feed.cardOf(loose[0]?.id ?? "");

  return (
    <div ref={box} className="channel-enter relative flex max-w-full justify-end">
      <button
        type="button"
        aria-expanded={open}
        aria-label={view ? `${view.plan.title}: ${view.plan.done} of ${view.plan.steps.length} steps done` : `${loose.length} working`}
        onClick={() => setOpen(!open)}
        className={cn("channel-header channel-progress pointer-events-auto relative flex h-8 max-w-[min(18rem,100%)] min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-full pr-2.5 pl-3 text-[12px] text-ink", focusRing)}
      >
        <StepGlyph state={state} />
        {view ? (
          <>
            <Label
              title={view.plan.title}
              detail={asking ? "Waiting for your answer" : first ? first.step.text + (view.now.length > 1 ? ` +${view.now.length - 1}` : "") : ""}
              tone={waiting ? "text-warn" : "text-muted"}
              hideNarrow
            />
            <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
              {view.plan.done}/{view.plan.steps.length}
            </span>
            <span aria-hidden className="absolute inset-x-4 bottom-0 h-[2px] overflow-hidden rounded-full bg-ink/10">
              <span className="block h-full rounded-full bg-ok transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${(view.plan.done / view.plan.steps.length) * 100}%` }} />
            </span>
          </>
        ) : (
          <LooseLabel members={loose} />
        )}
        <Symbol name="team.expand" className={cn("size-3.5 text-muted transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {open ? (
        <div role="dialog" aria-label="Progress" className="channel-progress-panel channel-enter pointer-events-auto absolute top-10 right-0 flex max-h-[min(28rem,60vh)] w-[min(24rem,100cqw)] flex-col overflow-hidden rounded-[14px]">
          {view ? (
            <div className="shrink-0 px-3 pt-2.5 pb-2">
              <div className="mb-2 flex items-center gap-2 text-[12.5px]">
                <span className="min-w-0 flex-1 truncate font-medium text-ink">{view.plan.title}</span>
                <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
                  {view.plan.done} of {view.plan.steps.length} done
                </span>
              </div>
              <PlanBar plan={view.plan} view={view} />
            </div>
          ) : null}
          <div className="min-h-0 overflow-auto px-3 py-1.5">
            {view ? <LiveSteps view={view} onLeave={close} /> : null}
            {loose.length ? (
              <div className={cn("flex flex-col", view && "mt-1.5 border-t border-ink/[0.08] pt-1.5")}>
                {loose.map((member) => (
                  <LooseRow key={member.id} member={member} onLeave={close} />
                ))}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-1 border-t border-ink/[0.08] px-1.5 py-1 empty:hidden">
            {view ? <ContinuePlan view={view} onLeave={close} /> : null}
            {target ? (
              <Quiet
                onClick={() => {
                  close();
                  onJump(target);
                }}
              >
                <Symbol name="team.jump" className="size-3" />
                Show in chat
              </Quiet>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Share of the text room the detail keeps when both it and the title are long. */
const DETAIL_SHARE = 0.4;

/** A title and a detail on one line. The detail gives way first, down to its share. */
function Label({ title, detail, tone, hideNarrow = false }: { title: string; detail: string; tone: string; hideNarrow?: boolean }) {
  const box = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const [head, rest] = el ? ([...el.children] as HTMLElement[]) : [];
    if (!el || !rest) return;
    const width = (node: HTMLElement) => node.getBoundingClientRect().width;
    const fit = () => {
      // Measure both at full length, then hold whichever one fits so it never picks up a stray ellipsis.
      head.style.flexShrink = rest.style.flexShrink = "0";
      rest.style.minWidth = "";
      const room = width(el) - (parseFloat(getComputedStyle(el).columnGap) || 0);
      const lead = width(head);
      const want = width(rest);
      if (want === 0) {
        head.style.flexShrink = "";
        return;
      }
      if (lead + want <= room + 0.05) return;
      const floor = Math.min(want, Math.max(0, room * DETAIL_SHARE));
      if (lead <= room - floor) {
        rest.style.flexShrink = "1";
      } else if (floor === want) {
        head.style.flexShrink = "1";
      } else {
        rest.style.minWidth = `${floor}px`;
        rest.style.flexShrink = "100000";
        head.style.flexShrink = "1";
      }
    };
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(el);
    return () => {
      sizes.disconnect();
      head.style.flexShrink = "";
    };
  }, [title, detail]);
  return (
    <span ref={box} className="flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate font-medium">{title}</span>
      {detail ? <span className={cn("min-w-0 truncate", tone, hideNarrow && "@max-sm:hidden")}>{detail}</span> : null}
    </span>
  );
}

function useLoose(member: LiveCaptainMember) {
  const feed = useFeed();
  const now = useFeedLive();
  const queued = member.status === QUEUED_STATUS;
  const waiting = now.approvals.some((row) => row.member_id === member.id) || now.shell?.chatId === member.id;
  const data = useMemberRuns({ captainId: feed.chatId, home: feed.home, id: member.id, remote: feed.remote, working: !queued, enabled: false, signal: now.signals.get(member.id) ?? "" });
  const last = data?.runs[data.runs.length - 1];
  const summary = last && !last.report ? last : null;
  const plan = summary?.plan ?? null;
  const state: StepState = waiting ? "waiting" : queued ? "queued" : "working";
  const text = STEP_NOTE[state] ?? (plan?.steps.find((s) => s.status === "active")?.text || memberActivity(member.status, summary));
  return { plan, state, text, queued };
}

function LooseLabel({ members }: { members: LiveCaptainMember[] }) {
  const one = useLoose(members[0]);
  if (members.length > 1) return <span className="truncate font-medium">{members.length} members working</span>;
  return (
    <>
      <Label title={members[0].name} detail={one.text} tone="text-muted" />
      {one.plan ? (
        <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
          {one.plan.done}/{one.plan.steps.length}
        </span>
      ) : null}
    </>
  );
}

function LooseRow({ member, onLeave }: { member: LiveCaptainMember; onLeave: () => void }) {
  const feed = useFeed();
  const { plan, state, text, queued } = useLoose(member);
  return (
    <button
      type="button"
      onClick={() => {
        onLeave();
        feed.openMember(member.id);
      }}
      className={cn("-mx-1.5 flex cursor-pointer items-center gap-2 rounded-[8px] px-1.5 py-1.5 text-left hover:bg-wash", focusRing)}
    >
      <MemberMark small member={{ role: member.role, roleLabel: member.name }} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] leading-[18px] font-medium text-ink">{member.name}</span>
        <span className={cn("block truncate text-[11.5px] leading-4", state === "waiting" ? "text-warn" : "text-muted")}>{text}</span>
      </span>
      {plan ? (
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted tabular-nums">
          <PlanBar plan={plan} mini />
          {plan.done}/{plan.steps.length}
        </span>
      ) : null}
      {queued ? null : <RunningElapsed startedAt={member.started_at} className="shrink-0 text-[11px] text-muted tabular-nums" />}
    </button>
  );
}
