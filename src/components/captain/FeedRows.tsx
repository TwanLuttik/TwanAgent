import { memo, useMemo, useState, type ReactNode } from "react";
import { askAnswer } from "../../lib/captain-cards";
import { memberWork, plainPreview, type MemberStep } from "../../lib/captain-member";
import { triggerLabel, type CaptainDetail } from "../../lib/captain-settings";
import { deleteCaptainMemory, deleteCaptainRoutine, runCaptainRoutine, saveCaptainMemory, saveCaptainRoutine } from "../../lib/captain-store";
import type { FeedAsk, FeedEvent, FeedSteps } from "../../lib/captain-timeline";
import { cn } from "../../lib/cn";
import { shotInfoFor } from "../../lib/page-shot";
import { ChatMarkdown } from "../ChatMarkdown";
import { PromptImages } from "../PromptImages";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { Chevron, FEED_TEXT, FeedError, Panel, Pill, Quiet, Tick, useFeed, useFeedAction, useLatch, useOpenCaptain } from "./FeedBits";
import { StepList } from "./MemberActivity";

// ---------- Questions ----------

export function QuestionCard({ ask, onAnswer }: { ask: FeedAsk; onAnswer: (text: string) => void }) {
  const { compose, captain } = useFeed();
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, latch] = useLatch();
  const answer = (text: string) => {
    if (sending) return;
    latch();
    onAnswer(text);
  };
  const rich = ask.multiple || ask.choices.some((row) => row.detail || row.recommended);

  if (!ask.open) {
    return (
      <Panel className="px-3.5 py-3">
        <ChatMarkdown text={ask.question} className={`${FEED_TEXT} text-ink/80`} />
        {ask.picked.length ? (
          <ul className="m-0 mt-2 flex list-none flex-wrap gap-1.5 p-0" aria-label="Your answer">
            {ask.picked.map((label) => (
              <li key={label} title={ask.choices.find((row) => row.label === label)?.detail || undefined} className="inline-flex min-h-7 items-center gap-1.5 rounded-full bg-(--bubble-mine) px-3 py-1 text-[12px] font-medium text-white">
                <Symbol name="checkmark" className="size-3 shrink-0" />
                {label}
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 mt-1.5 text-[12px] text-muted">{ask.answer ? "You answered below" : "Not answered"}</p>
        )}
      </Panel>
    );
  }

  return (
    <Panel className="px-3.5 py-3">
      <p className="m-0 mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-muted">
        <Symbol name="bubble.dots" className="size-3.5" />
        {captain} asks{ask.multiple ? " · pick any" : ""}
      </p>
      <ChatMarkdown text={ask.question} className={`${FEED_TEXT} font-medium text-ink`} />
      {rich ? (
        <div role={ask.multiple ? "group" : undefined} className="mt-3 flex flex-col gap-1.5">
          {ask.choices.map((row) => {
            const on = picked.includes(row.label);
            return (
              <button
                key={row.label}
                type="button"
                disabled={sending}
                role={ask.multiple ? "checkbox" : undefined}
                aria-checked={ask.multiple ? on : undefined}
                onClick={() => (ask.multiple ? setPicked(on ? picked.filter((p) => p !== row.label) : [...picked, row.label]) : answer(row.label))}
                className={cn(
                  "group/choice flex w-full cursor-pointer items-start gap-2.5 rounded-[12px] px-3 py-2.5 text-left disabled:cursor-default disabled:opacity-60",
                  on ? "bg-ink/[0.12]" : "bg-ink/[0.05] hover:bg-ink/[0.1]",
                  controlTransition,
                  focusRing,
                )}
              >
                {ask.multiple ? (
                  <span className="flex h-5 items-center">
                    <Tick on={on} />
                  </span>
                ) : null}
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] leading-5 font-medium text-ink">
                    {row.label}
                    {row.recommended ? <span className="rounded-full bg-accent/15 px-2 text-[11px] leading-[18px] font-medium text-accent">Recommended</span> : null}
                  </span>
                  {row.detail ? <span className="mt-0.5 block text-[12px] leading-[1.5] text-muted">{row.detail}</span> : null}
                </span>
                {ask.multiple ? null : <Symbol name="chevron.right" className="mt-1 size-3 shrink-0 text-muted opacity-50 group-hover/choice:opacity-100" />}
              </button>
            );
          })}
        </div>
      ) : ask.choices.length ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {ask.choices.map((row) => (
            <Pill key={row.label} disabled={sending} onClick={() => answer(row.label)}>
              {row.label}
            </Pill>
          ))}
        </div>
      ) : null}
      {ask.multiple || compose ? (
        <div className="mt-2.5 flex items-center gap-2">
          {ask.multiple ? (
            <Pill solid disabled={!picked.length || sending} onClick={() => answer(askAnswer(ask.choices.map((row) => row.label).filter((label) => picked.includes(label))))}>
              {picked.length ? `Send ${picked.length} selected` : "Send"}
            </Pill>
          ) : null}
          {compose ? (
            <Quiet onClick={() => compose("")} className={ask.multiple ? "" : "-ml-1.5"}>
              <Symbol name="pencil" className="size-3" />
              {ask.choices.length ? "Something else" : "Write an answer"}
            </Quiet>
          ) : null}
        </div>
      ) : null}
    </Panel>
  );
}

// ---------- Steps ----------

/** A step list without the closing reply `memberWork` would set aside. */
export function workSteps(messages: FeedSteps["messages"]): MemberStep[] {
  return memberWork([...messages, { role: "user", content: "" }]).steps;
}

export function StepsBody({ id, steps }: { id: string; steps: FeedSteps }) {
  const list = useMemo(() => workSteps(steps.messages), [steps]);
  return (
    <div className="channel-enter mt-1.5 mb-1 ml-[11px] border-l border-ink/10 py-1 pl-4">
      <StepList id={id} steps={list} />
    </div>
  );
}

export const StepsRow = memo(function StepsRow({ id, steps }: { id: string; steps: FeedSteps }) {
  const [open, setOpen] = useState(false);
  const info = useMemo(() => shotInfoFor(steps.shots, steps.messages), [steps]);
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn("flex min-h-7 max-w-full cursor-pointer items-center gap-2 rounded-[8px] pr-2 text-left text-[12px] text-muted hover:text-ink", controlTransition, focusRing)}>
        <span className="flex size-6 shrink-0 items-center justify-center">
          <Chevron open={open} />
        </span>
        <span className="min-w-0 truncate">{steps.summary}</span>
      </button>
      {open ? <StepsBody id={id} steps={steps} /> : steps.shots.length ? (
        <div className="mt-1.5 pl-8">
          <PromptImages images={steps.shots} info={info} frame="page" />
        </div>
      ) : null}
    </div>
  );
});

// ---------- Events ----------

export function EventLine({ icon, label, subject, detail, children, error, gone }: { icon: string; label: string; subject?: string; detail?: string; children?: ReactNode; error?: string; gone?: boolean }) {
  const [open, setOpen] = useState(false);
  const more = Boolean(detail) || (subject?.length ?? 0) > 70;
  const words = (
    <>
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.06]">
        <Symbol name={icon} className="size-3" />
      </span>
      <span className={cn("min-w-0 py-0.5", open ? "[overflow-wrap:anywhere]" : "truncate")}>
        <span className="text-muted">{label}</span>
        {subject ? <span className={cn("ml-1.5", gone ? "text-muted line-through" : "text-ink/85")}>{subject}</span> : null}
      </span>
    </>
  );
  return (
    <div className="text-[12px] leading-5 text-muted">
      <div className="flex min-h-7 items-start gap-1">
        {more ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn("flex min-h-7 min-w-0 cursor-pointer items-start gap-2 rounded-[8px] pt-0.5 pr-1 text-left", focusRing)}>
            {words}
          </button>
        ) : (
          <div className="flex min-h-7 min-w-0 items-start gap-2 pt-0.5 pr-1">{words}</div>
        )}
        <div className="flex min-h-7 shrink-0 items-center">{children}</div>
      </div>
      {open && detail ? <p className="m-0 mt-0.5 mb-1 pl-8 whitespace-pre-wrap text-ink/75 [overflow-wrap:anywhere]">{detail}</p> : null}
      <FeedError text={error ?? ""} className="pl-8" />
    </div>
  );
}

export function EventRow({ event, detail }: { event: FeedEvent; detail: CaptainDetail | null }) {
  const feed = useFeed();
  const open = useOpenCaptain("", event.type === "handoff" ? event.name : "", event.type === "handoff");
  const { busy, error, run } = useFeedAction();
  const [undone, setUndone] = useState(false);
  const view = (tab: "memory" | "routines") => (feed.openPanel ? <Quiet onClick={() => feed.openPanel?.(tab)}>View</Quiet> : null);

  switch (event.type) {
    case "memory": {
      const saved = detail?.memories.find((row) => row.id === event.id);
      // Only the note this event wrote can be taken back.
      const current = Boolean(saved) && saved!.text.trim() === [...event.note].slice(0, 1000).join("").trim();
      return (
        <EventLine icon="brain" label={undone ? "Forgot" : event.updated ? "Updated memory" : "Remembered"} subject={event.note} gone={undone} error={error}>
          {undone ? (
            <Quiet disabled={busy} onClick={() => void run(() => saveCaptainMemory(feed.chatId, event.note)).then((ok) => ok && setUndone(false))}>
              Restore
            </Quiet>
          ) : (
            <>
              {saved ? view("memory") : null}
              {current && !event.updated ? (
                <Quiet disabled={busy} onClick={() => void run(() => deleteCaptainMemory(feed.chatId, event.id)).then((ok) => ok && setUndone(true))}>
                  Undo
                </Quiet>
              ) : null}
            </>
          )}
        </EventLine>
      );
    }
    case "forgot":
      return <EventLine icon="brain" label="Forgot a memory">{view("memory")}</EventLine>;
    case "job":
      return (
        <EventLine icon="person" label="New job" subject={plainPreview(event.job, 2000)}>
          <Quiet onClick={feed.openSettings}>Edit</Quiet>
        </EventLine>
      );
    case "routine": {
      const row = detail?.routines.find((r) => r.id === event.id);
      const when = triggerLabel(event.trigger).replace(/^Once, /, "");
      const ran = event.once && row && !row.enabled && row.last_run > 0;
      const state = !detail ? "" : !row ? (undone ? "Cancelled" : "Removed") : ran ? row.last_status || "Done" : !row.enabled ? "Paused" : "";
      return (
        <EventLine
          icon={event.once ? "clock" : "arrow.2.circlepath"}
          label={`${event.once ? "Follow-up" : "Routine"} · ${when} ·`}
          subject={event.title}
          detail={row?.prompt}
          gone={Boolean(detail) && !row}
          error={error}
        >
          {state ? <span className="px-1.5 text-muted/80">{state}</span> : null}
          {row && !ran ? (
            event.once ? (
              <>
                <Quiet disabled={busy} onClick={() => void run(() => runCaptainRoutine(feed.chatId, row.id))}>Run now</Quiet>
                <Quiet disabled={busy} onClick={() => void run(() => deleteCaptainRoutine(feed.chatId, row.id)).then((ok) => ok && setUndone(true))}>Cancel</Quiet>
              </>
            ) : (
              <>
                {view("routines")}
                <Quiet disabled={busy} onClick={() => void run(() => saveCaptainRoutine(feed.chatId, { ...row, enabled: !row.enabled }))}>{row.enabled ? "Pause" : "Resume"}</Quiet>
              </>
            )
          ) : null}
        </EventLine>
      );
    }
    case "unscheduled":
      return <EventLine icon="clock" label="Removed" subject={event.title} />;
    case "handoff": {
      return (
        <EventLine icon="arrow.up.forward" label="Handed to" subject={event.name} detail={event.message}>
          {open ? <Quiet onClick={open}>Open</Quiet> : null}
        </EventLine>
      );
    }
  }
}

export const QuickReplies = memo(function QuickReplies({ replies }: { replies: string[] }) {
  const { send } = useFeed();
  const [sent, latch] = useLatch(6000);
  if (!send || !replies.length || sent) return null;
  return (
    <div className="channel-enter mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label="Suggested replies">
      {replies.map((reply) => (
        <button
          key={reply}
          type="button"
          onClick={() => {
            latch();
            send(reply);
          }}
          className={cn("channel-reply inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-left text-[12px] leading-4 font-medium", focusRing)}
        >
          <Symbol name="arrow.turn.down.right" className="size-3 shrink-0 opacity-60" />
          {reply}
        </button>
      ))}
    </div>
  );
});
