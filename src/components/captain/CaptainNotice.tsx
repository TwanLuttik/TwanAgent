import { useEffect, useRef, useState, type CSSProperties } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useNoticeTimer } from "../../hooks/useNoticeTimer";
import { captainAvatarColor, captainBubbleFill, type CaptainAvatarType } from "../../lib/captain-avatar";
import { canApproveInline, noticeAge, noticeFrom, noticeLifetime, type CaptainNotice, type NoticeKind } from "../../lib/captain-notice";
import { cn } from "../../lib/cn";
import { CaptainAvatar } from "../CaptainAvatar";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui/button";
import { focusRing } from "../ui/styles";
import { Pill } from "./FeedBits";

export type NoticeFace = { avatar: CaptainAvatarType; color: string; seed: number };

const LOOK: Record<NoticeKind, { icon: string; tone?: string; action: string }> = {
  update: { icon: "bubble.left.fill", action: "Open" },
  question: { icon: "bubble.dots", tone: "var(--color-warn)", action: "Answer" },
  approval: { icon: "lock.fill", tone: "var(--color-warn)", action: "Review" },
  error: { icon: "exclamationmark.triangle.fill", tone: "var(--color-err)", action: "See what happened" },
};

const rgb = (c: readonly number[]) => `rgb(${c[0]} ${c[1]} ${c[2]})`;

export function CaptainNoticeCard({
  notice,
  face,
  project = "",
  now,
  paused = false,
  timed = true,
  onOpen,
  onDismiss,
  onAnswer,
}: {
  notice: CaptainNotice;
  face: NoticeFace;
  project?: string;
  now: number;
  paused?: boolean;
  /** False keeps the card up, for samples. */
  timed?: boolean;
  onOpen: () => void;
  onDismiss: () => void;
  /** Present while the approval behind this notice is still open. */
  onAnswer?: (allow: boolean) => void;
}) {
  const look = LOOK[notice.kind];
  const palette = captainAvatarColor(face.color);
  const life = timed ? noticeLifetime(notice.kind) : 0;
  useNoticeTimer(life, paused, onDismiss);
  const inline = Boolean(onAnswer) && canApproveInline(notice.action);
  const style = {
    "--notice-tone": look.tone ?? rgb(palette.from),
    "--notice-tone-end": look.tone ?? rgb(palette.to),
    "--notice-fill": rgb(captainBubbleFill(palette)),
    "--notice-life": `${life}ms`,
  } as CSSProperties;

  return (
    <article
      className="captain-notice channel-feed group relative overflow-hidden text-ink"
      data-kind={notice.kind}
      data-paused={paused ? "" : undefined}
      style={style}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onDismiss();
      }}
    >
      <div className={cn("flex items-start gap-3 p-3.5", life > 0 && "pb-4")}>
        <span className="relative mt-0.5 flex shrink-0">
          <CaptainAvatar color={face.color} seed={face.seed} className="captain-notice-face size-9 shrink-0 [image-rendering:pixelated]" />
          <span aria-hidden className="captain-notice-badge absolute -right-1 -bottom-1 flex size-[18px] items-center justify-center rounded-full">
            <Symbol name={look.icon} className="size-2.5" />
          </span>
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex h-5 items-center gap-1.5">
            <span className="min-w-0 truncate text-[13px] leading-5 font-semibold">{notice.name}</span>
            {project ? <span className="min-w-0 shrink-[3] truncate text-[12px] leading-5 text-muted">{project}</span> : null}
            <span className="ml-auto shrink-0 pl-1 text-[11px] leading-5 text-muted tabular-nums">{noticeAge(notice.at, now)}</span>
            <IconButton label="Dismiss" tone="flat" size="sm" onClick={onDismiss} className="relative z-[1] -mr-1 rounded-full!">
              <Symbol name="xmark" className="size-3" />
            </IconButton>
          </div>

          <button
            type="button"
            onClick={onOpen}
            aria-label={`${notice.name}: ${notice.who ? `${notice.who}, ` : ""}${notice.label}. ${look.action}`}
            aria-describedby={`notice-${notice.key}`}
            className="captain-notice-open block w-full cursor-pointer text-left outline-none after:absolute after:inset-0 after:content-['']"
          >
            <span className="captain-notice-label block truncate text-[12px] leading-4 font-medium">
              {notice.who ? `${notice.who} ${notice.label.charAt(0).toLowerCase()}${notice.label.slice(1)}` : notice.label}
            </span>
            <span id={`notice-${notice.key}`} className="mt-1.5 block">
              {notice.title ? <span className="block truncate text-[13px] leading-[1.45] font-medium">{notice.title}</span> : null}
              {notice.kind === "approval" ? (
                <span className="captain-notice-code block px-2.5 py-1.5 font-mono text-[12px] leading-[1.5] [overflow-wrap:anywhere] whitespace-pre-wrap">
                  <span className={inline ? undefined : "line-clamp-3"}>{notice.action}</span>
                </span>
              ) : (
                <span className="captain-notice-body line-clamp-3 text-[13px] leading-[1.45] [overflow-wrap:anywhere]">
                  {notice.body.map((span, i) =>
                    span.style === "code" ? (
                      <code key={i} className="rounded-[4px] bg-wash-strong px-1 py-px font-mono text-[11.5px] text-ink">{span.text}</code>
                    ) : span.style === "bold" ? (
                      <strong key={i} className="font-semibold text-ink">{span.text}</strong>
                    ) : (
                      <span key={i}>{span.text}</span>
                    ),
                  )}
                </span>
              )}
            </span>
          </button>

          {notice.kind !== "update" ? (
            <div className="pointer-events-none relative z-[1] mt-3 flex flex-wrap gap-1.5 [&>button]:pointer-events-auto">
              {inline ? (
                <>
                  <Pill solid icon="checkmark" onClick={() => onAnswer?.(true)}>Approve</Pill>
                  <Pill onClick={() => onAnswer?.(false)}>Skip</Pill>
                  <Pill onClick={onOpen} className="ml-auto">Open</Pill>
                </>
              ) : (
                <Pill solid icon={notice.kind === "question" ? "bubble.left" : "arrow.up.forward"} onClick={onOpen}>{look.action}</Pill>
              )}
            </div>
          ) : null}
        </div>
      </div>
      {life > 0 ? <span aria-hidden className="captain-notice-timer absolute inset-x-5 bottom-[5px] h-[2px] rounded-full" /> : null}
    </article>
  );
}

/** The corner stack. Hovering or focusing it holds every countdown. */
export function CaptainNoticeStack({
  notices,
  awake,
  now,
  faceOf,
  projectOf,
  answerOf,
  onOpen,
  onDismiss,
  onClear,
}: {
  notices: CaptainNotice[];
  /** The window has focus. Nobody is watching otherwise. */
  awake: boolean;
  now: number;
  faceOf: (id: string) => NoticeFace;
  projectOf: (notice: CaptainNotice) => string;
  answerOf: (notice: CaptainNotice) => ((allow: boolean) => void) | undefined;
  onOpen: (notice: CaptainNotice) => void;
  onDismiss: (key: string) => void;
  onClear: () => void;
}) {
  const still = useReducedMotion();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const dragged = useRef(false);
  const stack = useRef<HTMLElement>(null);
  // A card removed under the pointer or focus sends no leave or blur.
  useEffect(() => {
    const node = stack.current;
    if (!node) return;
    if (!notices.length || !node.matches(":hover")) setHover(false);
    if (!notices.length || !node.contains(document.activeElement)) setFocus(false);
  }, [notices]);
  const paused = !awake || hover || focus;

  return (
    <section
      ref={stack}
      aria-label="Captain notifications"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-[70] flex w-[23rem] max-w-[calc(100%-2rem)] flex-col items-end gap-2.5"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={(event) => setFocus(event.target.matches(":focus-visible"))}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
      }}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {notices.length > 1 ? (
          <motion.button
            key="clear"
            layout={!still}
            type="button"
            onClick={onClear}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className={cn("channel-header pointer-events-auto h-7 cursor-pointer rounded-full px-3 text-[12px] font-medium text-muted hover:text-ink", focusRing)}
          >
            Clear all
          </motion.button>
        ) : null}
        {notices.map((notice) => (
          <motion.div
            key={notice.key}
            layout={still ? false : "position"}
            className="pointer-events-auto w-full origin-bottom-right"
            initial={still ? { opacity: 0 } : { opacity: 0, y: 28, scale: 0.94 }}
            animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
            exit={still ? { opacity: 0 } : { opacity: 0, x: 48, scale: 0.96, transition: { duration: 0.18, ease: "easeIn" } }}
            transition={still ? { duration: 0.15 } : { type: "spring", stiffness: 380, damping: 30, mass: 0.9 }}
            drag="x"
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={{ left: 0.05, right: 0.8 }}
            dragSnapToOrigin
            onPointerDownCapture={() => {
              dragged.current = false;
            }}
            onDragStart={() => {
              dragged.current = true;
            }}
            onDragEnd={(_, info) => {
              if (info.offset.x > 90 || info.velocity.x > 600) onDismiss(notice.key);
            }}
            onClickCapture={(event) => {
              // Letting go after a swipe is not a click.
              if (!dragged.current || event.detail === 0) return;
              dragged.current = false;
              event.stopPropagation();
              event.preventDefault();
            }}
          >
            <CaptainNoticeCard
              notice={notice}
              face={faceOf(notice.captainId)}
              project={projectOf(notice)}
              now={now}
              paused={paused}
              onOpen={() => onOpen(notice)}
              onDismiss={() => onDismiss(notice.key)}
              onAnswer={answerOf(notice)}
            />
          </motion.div>
        ))}
      </AnimatePresence>
    </section>
  );
}

const SAMPLE_APPROVAL = { id: "sample", captain_id: "s1", member_id: "m", who: "Login fix", action: "npm run migrate -- --prod", created_at: 0 };
const SAMPLES = (
  [
    ["Ada", "update", "The fix is in and **all 42 tests pass**. I pushed it to `main` and the deploy finished cleanly.", { avatar: "wave", color: "blue", seed: 1 }],
    ["Linus", "needs_you", "Login fix needs approval: npm run migrate -- --prod", { avatar: "spark", color: "flare", seed: 2 }],
    ["Grace", "needs_you", "Should I roll this out behind a feature flag or ship it to everyone?", { avatar: "rings", color: "dusk", seed: 3 }],
    ["Iris", "error", "Couldn't continue: the model provider is overloaded. Try again in a minute.", { avatar: "crest", color: "aurora", seed: 4 }],
  ] as const
).map(([name, kind, text, face], i) => ({
  face,
  notice: noticeFrom({ id: i, captain_id: `s${i}`, name, home: "", kind, text, at: 1, notify: true }, `sample-${i}`, [SAMPLE_APPROVAL]),
}));
const noop = () => undefined;

/** One of each notice, for the Components screen. */
export function CaptainNoticeSamples() {
  return (
    <div className="flex flex-wrap items-start gap-3">
      {SAMPLES.map(({ face, notice }) => (
        <div key={notice.key} className="w-[23rem] max-w-full">
          <CaptainNoticeCard notice={notice} face={face} project="storefront" now={1} timed={false} onOpen={noop} onDismiss={noop} onAnswer={notice.approvalId ? noop : undefined} />
        </div>
      ))}
    </div>
  );
}
