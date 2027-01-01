import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { afterLayout } from "../lib/after-layout";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { RiseSwap } from "./RiseSwap";
import {
  foldToolTrailRows,
  toolTrailKind,
  toolTrailParts,
  toolTrailTypeIcon,
  type ToolFileChange,
  type ToolTrailRow,
} from "../lib/core";
import { loadExpandEdits, loadExpandToolCalls, subscribePrefs } from "../lib/prefs";
import {
  collapsedToolRows,
  finishedCountLine,
  finishedToolCounts,
  finishedToolLine,
  fitSummaryVisible,
  summaryChips,
  toolMatchesChip,
  type FinishedToolCount,
  type SummaryChip,
} from "../lib/tool-line";
import { toolRevealNextAt, toolRevealSteps, toolRowsVisibleOnMount } from "../lib/tool-reveal";
import { isSubagentLabel, subagentCardTitle, type SubagentRun } from "../lib/subagent";
import { Symbol } from "./Symbol";
import { InlineEditDiff, SubagentConversationCard, ToolDetail } from "./ToolBody";

const REVEAL = { duration: 0.22, ease: [0.22, 1, 0.36, 1] as const };
const POP_MS = 160;
const POP_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const CHIP_HOVER =
  "rounded-[4px] px-1 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none hover:bg-wash-strong hover:text-ink";

type LineChange = { additions: number; deletions: number };

function summedLineChange(details: (ToolFileChange | null)[]): LineChange {
  let additions = 0;
  let deletions = 0;
  for (const row of details) {
    if (!row) continue;
    additions += row.additions;
    deletions += row.deletions;
  }
  return { additions, deletions };
}

/** Spoken after the summary so the green and red counts are not just a bare number. */
function lineChangeLabel(diff: LineChange): string {
  const parts: string[] = [];
  if (diff.additions > 0) parts.push(`${diff.additions} ${diff.additions === 1 ? "line" : "lines"} added`);
  if (diff.deletions > 0) parts.push(`${diff.deletions} ${diff.deletions === 1 ? "line" : "lines"} removed`);
  return parts.join(", ");
}

/**
 * Folded-row labels already painted, keyed by conversation. A live trail
 * remounts when text lands between tool batches, so this survives that remount.
 * Missing until the first paint, which is how selecting a running chat stays still.
 */
const seenToolSignatures = new Map<string, string>();

export function resetSeenToolSignatures(): void {
  seenToolSignatures.clear();
}

/** Drop one chat so the next time it opens, its current rows do not animate in. */
export function forgetSeenToolSignature(conversationId: string): void {
  if (conversationId) seenToolSignatures.delete(conversationId);
}

function useExpandToolCalls(): boolean {
  const [on, setOn] = useState(() => loadExpandToolCalls());
  useEffect(() => subscribePrefs(() => setOn(loadExpandToolCalls())), []);
  return on;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Reveal rows one at a time. A burst waits 200ms between rows; a row that arrives on its own does not.
 * Rows already present on mount render immediately. Only rows that arrive while this trail is open stagger in.
 */
function useStaggeredCount(total: number, signature: string, seen: number): number {
  const [shown, setShown] = useState(seen);
  const shownRef = useRef(seen);
  const queuedRef = useRef(seen);
  const nextAt = useRef(0);
  const signatureRef = useRef(signature);
  const timers = useRef<number[]>([]);

  useEffect(() => {
    const previous = signatureRef.current;
    const previousCount = previous ? previous.split("\n").length : 0;
    // A folded row keeps its slot when its label changes, like "Read app.ts" becoming "Read app.ts ×2".
    const appended =
      total >= queuedRef.current &&
      (signature === previous ||
        (previous.length > 0 && signature.startsWith(`${previous}\n`)) ||
        (previousCount > 0 && total === previousCount));
    signatureRef.current = signature;
    if (!appended) {
      for (const id of timers.current) window.clearTimeout(id);
      timers.current = [];
      queuedRef.current = total;
      shownRef.current = total;
      nextAt.current = 0;
      setShown(total);
      return;
    }
    if (total <= queuedRef.current) return;
    if (prefersReducedMotion()) {
      queuedRef.current = total;
      shownRef.current = total;
      nextAt.current = 0;
      setShown(total);
      return;
    }
    const now = performance.now();
    const from = queuedRef.current;
    const steps = toolRevealSteps(total, from, now, nextAt.current);
    queuedRef.current = total;
    nextAt.current = toolRevealNextAt(total, from, now, nextAt.current);
    for (const step of steps) {
      const timer = window.setTimeout(() => {
        shownRef.current = Math.max(shownRef.current, step.index + 1);
        setShown(shownRef.current);
      }, step.delay);
      timers.current.push(timer);
    }
  }, [total, signature, seen]);

  useEffect(
    () => () => {
      for (const id of timers.current) window.clearTimeout(id);
    },
    [],
  );

  return shown;
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameDetails(
  a: readonly (ToolFileChange | null)[] | undefined,
  b: readonly (ToolFileChange | null)[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    if (!left || !right) return false;
    if (left.path !== right.path || left.additions !== right.additions || left.deletions !== right.deletions) return false;
    if (!sameStrings(left.added, right.added) || !sameStrings(left.removed, right.removed)) return false;
  }
  return true;
}

export const ToolTrail = memo(function ToolTrail({
  labels,
  files: _files = [],
  details = [],
  commands = [],
  openIds = [],
  live,
  conversationId = "",
  model = "",
  modelName = "",
  runningOpenIds,
  runs,
  onOpen,
  expanded,
}: {
  labels: string[];
  /** Kept for callers. Line counts now render on the edit row itself. */
  files?: ToolFileChange[];
  details?: (ToolFileChange | null)[];
  commands?: string[];
  /** Conversation ids aligned with `labels`. A subagent row opens that chat. */
  openIds?: string[];
  live: boolean;
  /** Scopes the "already shown" rows to this chat, so switching chats starts fresh. */
  conversationId?: string;
  model?: string;
  modelName?: string;
  runningOpenIds?: ReadonlySet<string>;
  /** Live tool label and start time, keyed by the subagent conversation id. */
  runs?: Readonly<Record<string, SubagentRun>>;
  onOpen?: (id: string) => void;
  /** When set, ignore the Appearance switch. The component screen pins the folded look. */
  expanded?: boolean;
}) {
  const rows = foldToolTrailRows(labels, details, commands, openIds);
  const signature = rows.map((row) => row.label).join("\n");
  if (rows.length === 0) return null;
  const trail = { model, modelName, runningOpenIds, runs, onOpen };
  const summary = finishedToolLine(labels);
  const counts = finishedToolCounts(labels);
  const diff = summedLineChange(details);
  if (!live) {
    // History renders before the live trail. Writing its labels here made opening
    // a running chat look like a new batch, so every call already finished staggered in.
    return (
      <ToolTrailRows rows={rows} summary={summary} counts={counts} diff={diff} trail={trail} expanded={expanded} />
    );
  }
  return (
    <LiveToolTrail
      key={conversationId}
      rows={rows}
      signature={signature}
      conversationId={conversationId}
      summary={summary}
      counts={counts}
      diff={diff}
      trail={trail}
      expanded={expanded}
    />
  );
}, (prev, next) =>
  prev.live === next.live &&
  prev.conversationId === next.conversationId &&
  prev.model === next.model &&
  prev.modelName === next.modelName &&
  prev.onOpen === next.onOpen &&
  prev.expanded === next.expanded &&
  prev.runningOpenIds === next.runningOpenIds &&
  prev.runs === next.runs &&
  sameStrings(prev.labels, next.labels) &&
  sameStrings(prev.commands, next.commands) &&
  sameStrings(prev.openIds, next.openIds) &&
  sameDetails(prev.details, next.details),
);

type SubagentTrail = {
  model: string;
  modelName: string;
  runningOpenIds?: ReadonlySet<string>;
  runs?: Readonly<Record<string, SubagentRun>>;
  onOpen?: (id: string) => void;
};

function LiveToolTrail({
  rows,
  signature,
  conversationId,
  summary,
  counts,
  diff,
  trail,
  expanded,
}: {
  rows: ReturnType<typeof foldToolTrailRows>;
  signature: string;
  conversationId: string;
  summary: string;
  counts: FinishedToolCount[];
  diff: LineChange;
  trail: SubagentTrail;
  expanded?: boolean;
}) {
  // Read before this paint records itself, so a remount can tell new rows from ones already shown.
  // No signature means we just opened this chat: calls that already ran stay still.
  const [settledOnMount] = useState(() =>
    toolRowsVisibleOnMount(rows.length, signature, seenToolSignatures.get(conversationId) ?? ""),
  );
  const shown = useStaggeredCount(rows.length, signature, settledOnMount);
  const visible = rows.slice(0, shown);
  useEffect(() => {
    seenToolSignatures.set(conversationId, signature);
  }, [conversationId, signature]);
  return (
    <ToolTrailRows
      rows={visible}
      summary={summary}
      counts={counts}
      diff={diff}
      spinningLast
      animateFrom={settledOnMount}
      trail={trail}
      expanded={expanded}
    />
  );
}

function FinishedToolLine({
  text,
  counts,
  diff,
  open,
  focus,
  onFocus,
  onToggle,
}: {
  text: string;
  counts: FinishedToolCount[];
  diff: LineChange;
  open: boolean;
  /** Kinds lit in the expanded list. Empty until a category is hovered. */
  focus: string[] | null;
  onFocus: (keys: string[] | null) => void;
  onToggle: () => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const popId = useId();
  const showTimer = useRef(0);
  const hideTimer = useRef(0);
  const [pop, setPop] = useState(false);
  const canPop = counts.length > 0 && !open;

  useEffect(
    () => () => {
      window.clearTimeout(showTimer.current);
      window.clearTimeout(hideTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (canPop) return;
    window.clearTimeout(showTimer.current);
    window.clearTimeout(hideTimer.current);
    setPop(false);
  }, [canPop]);

  function armShow() {
    if (!canPop) return;
    window.clearTimeout(hideTimer.current);
    window.clearTimeout(showTimer.current);
    showTimer.current = window.setTimeout(() => setPop(true), 140);
  }

  function armHide() {
    window.clearTimeout(showTimer.current);
    hideTimer.current = window.setTimeout(() => setPop(false), 80);
  }

  const touched = diff.additions > 0 || diff.deletions > 0;
  const chips = useMemo(() => summaryChips(counts), [counts]);
  const [lead, ...rest] = chips;
  const lines = lineChangeLabel(diff);
  return (
    <div className="relative">
      <button
        ref={anchor}
        type="button"
        aria-expanded={open}
        aria-label={lines ? `${text}. ${lines}` : text}
        aria-describedby={pop ? popId : undefined}
        onClick={onToggle}
        onMouseEnter={armShow}
        onMouseLeave={armHide}
        onFocus={armShow}
        onBlur={armHide}
        className={`group inline-flex w-max max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[8px] py-0.5 pr-2 pl-1 text-left text-[13px] leading-5 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none hover:bg-wash ${
          open ? "bg-wash" : ""
        }`}
      >
        <span className="grid size-4 shrink-0 place-items-center text-muted group-hover:text-ink">
          <Symbol
            name="chevron.right"
            className={`size-3 transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
              open ? "rotate-90 text-ink" : ""
            }`}
          />
        </span>
        {lead ? (
          <>
            <SummaryChipLabel chip={lead} active={chipActive(focus, [lead.key])} onFocus={open ? onFocus : undefined} />
            {touched ? <LineChangeCounts additions={diff.additions} deletions={diff.deletions} /> : null}
            {rest.length > 0 ? (
              <SummaryTail chips={rest} focus={focus} onFocus={open ? onFocus : undefined} />
            ) : null}
          </>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted">{text}</span>
        )}
      </button>
      <ToolCountPop
        id={popId}
        counts={counts}
        diff={diff}
        anchor={anchor}
        open={pop && canPop}
        onMouseEnter={armShow}
        onMouseLeave={armHide}
      />
    </div>
  );
}

/** Drop the row highlight once the pointer leaves the category, even if it stays in the list. */
function leaveChip(event: { relatedTarget: EventTarget | null }, onFocus: (keys: string[] | null) => void) {
  const next = event.relatedTarget;
  if (next instanceof Element && next.closest("[data-summary-focus]")) return;
  onFocus(null);
}

function chipActive(focus: string[] | null, keys: string[]): boolean {
  return focus != null && focus.length === keys.length && focus.every((key, index) => key === keys[index]);
}

/** One category in the summary. Hovering it lights the matching rows below. */
function SummaryChipLabel({
  chip,
  active,
  truncate = false,
  onFocus,
}: {
  chip: SummaryChip;
  active: boolean;
  truncate?: boolean;
  onFocus?: (keys: string[] | null) => void;
}) {
  return (
    <span
      data-summary-focus=""
      className={`${CHIP_HOVER} text-ink ${truncate ? "min-w-0 truncate" : "shrink-0"} ${
        active ? "bg-wash-strong" : ""
      }`}
      onMouseEnter={
        onFocus
          ? (event) => {
              event.stopPropagation();
              onFocus([chip.key]);
            }
          : undefined
      }
      onMouseLeave={onFocus ? (event) => leaveChip(event, onFocus) : undefined}
    >
      {chip.label}
    </span>
  );
}

/** One quiet clause in the tail. The dot keeps it from running into the headline. */
function SummaryClause({
  chip,
  truncate = false,
  active = false,
  onFocus,
}: {
  chip: SummaryChip;
  truncate?: boolean;
  active?: boolean;
  onFocus?: (keys: string[] | null) => void;
}) {
  return (
    <span
      data-summary-chip=""
      className={`inline-flex items-baseline whitespace-nowrap ${truncate ? "min-w-0" : "shrink-0"}`}
    >
      <span aria-hidden className="px-1.5 text-muted/40">
        ·
      </span>
      <SummaryChipLabel chip={chip} active={active} truncate={truncate} onFocus={onFocus} />
    </span>
  );
}

/**
 * Room the tail can use in the row. The tail itself shrink-wraps, so its own
 * width changes when "List" becomes "1 more" and cannot be the measure.
 */
function tailRoom(tail: HTMLElement): number {
  const button = tail.parentElement;
  const limit = button?.parentElement;
  if (!button || !limit) return tail.clientWidth;
  const style = getComputedStyle(button);
  const pad = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const gap = Number.parseFloat(style.columnGap) || Number.parseFloat(style.gap) || 0;
  let siblings = 0;
  for (const child of button.children) {
    if (child === tail) continue;
    siblings += (child as HTMLElement).offsetWidth;
  }
  const gaps = gap * Math.max(0, button.childElementCount - 1);
  return Math.max(0, limit.clientWidth - pad - siblings - gaps);
}

const DIGIT_PX = 8;
/** The last fit per summary, so a chat opened again starts with the right chips. */
const fittedTails = new Map<string, number>();

/**
 * Clauses after the headline. They drop off whole, as "N more",
 * instead of a sentence that ends mid-word.
 */
function SummaryTail({
  chips,
  focus,
  onFocus,
}: {
  chips: SummaryChip[];
  focus: string[] | null;
  onFocus?: (keys: string[] | null) => void;
}) {
  const frame = useRef<HTMLSpanElement>(null);
  const sizer = useRef<HTMLSpanElement>(null);
  const signature = chips.map((chip) => `${chip.key}:${chip.count}:${chip.label}`).join("|");
  const [shown, setShown] = useState(() => fittedTails.get(signature) ?? chips.length);
  const chipsRef = useRef(chips);
  chipsRef.current = chips;

  useLayoutEffect(() => {
    const box = frame.current;
    const measure = sizer.current;
    if (!box || !measure) return;
    const limit = box.parentElement?.parentElement;
    let sizes: { widths: number[]; gap: number; more: number } | null = null;
    const fit = () => {
      const available = tailRoom(box);
      if (available <= 0) return;
      if (!sizes) {
        const nodes = [...measure.querySelectorAll<HTMLElement>("[data-summary-chip]")];
        const widths = nodes.map((node) => node.offsetWidth);
        if (!widths[0]) return;
        const gap =
          nodes.length > 1
            ? Math.max(0, (nodes[1]?.offsetLeft ?? 0) - (nodes[0]?.offsetLeft ?? 0) - (widths[0] ?? 0))
            : 0;
        const more = measure.querySelector<HTMLElement>("[data-summary-more]");
        sizes = { widths, gap, more: more?.offsetWidth ?? 0 };
      }
      const { widths, gap, more } = sizes;
      const next = fitSummaryVisible(widths, gap, available, (firstHidden) => {
        // The sizer holds two digits. Only the digit count changes the width.
        const hidden = chipsRef.current.slice(firstHidden).reduce((sum, chip) => sum + chip.count, 0);
        return more + (String(hidden).length - 2) * DIGIT_PX;
      });
      if (fittedTails.size > 400) fittedTails.clear();
      fittedTails.set(signature, next);
      setShown((current) => (current === next ? current : next));
    };
    return afterLayout(limit ?? box, fit);
  }, [signature]);

  const hidden = chips.slice(shown).reduce((sum, chip) => sum + chip.count, 0);
  const squeeze = shown <= 1;
  return (
    <span ref={frame} className="relative flex min-w-0 items-baseline overflow-hidden text-muted">
      <span
        ref={sizer}
        aria-hidden
        className="pointer-events-none invisible absolute top-0 left-0 flex w-max whitespace-nowrap"
      >
        {chips.map((chip) => (
          <SummaryClause key={chip.key} chip={chip} />
        ))}
        <span data-summary-more="" className="inline-flex shrink-0 items-baseline whitespace-nowrap">
          <span className="px-1.5">·</span>
          <span data-summary-more-label="" className="rounded-[4px] px-1 tabular-nums">
            99 more
          </span>
        </span>
      </span>
      {chips.slice(0, shown).map((chip, index) => (
        <SummaryClause
          key={chip.key}
          chip={chip}
          truncate={squeeze && index === 0}
          active={chipActive(focus, [chip.key])}
          onFocus={onFocus}
        />
      ))}
      {hidden > 0 ? (
        <span className="shrink-0 whitespace-nowrap">
          <span aria-hidden className="px-1.5 text-muted/40">
            ·
          </span>
          <span
            data-summary-focus=""
            className={`tabular-nums ${CHIP_HOVER} ${
              chipActive(focus, chips.slice(shown).map((chip) => chip.key)) ? "bg-wash-strong text-ink" : ""
            }`}
            onMouseEnter={
              onFocus
                ? (event) => {
                    event.stopPropagation();
                    onFocus(chips.slice(shown).map((chip) => chip.key));
                  }
                : undefined
            }
            onMouseLeave={onFocus ? (event) => leaveChip(event, onFocus) : undefined}
          >
            {hidden} more
          </span>
        </span>
      ) : null}
    </span>
  );
}

function countOwnsDiff(row: FinishedToolCount, counts: FinishedToolCount[]): boolean {
  const owner =
    counts.find((item) => item.type === "Edit") ??
    counts.find((item) => item.type === "Write") ??
    counts[0];
  return row.type === owner?.type;
}

function ToolCountPop({
  id,
  counts,
  diff,
  anchor,
  open,
  onMouseEnter,
  onMouseLeave,
}: {
  id: string;
  counts: FinishedToolCount[];
  diff: LineChange;
  anchor: RefObject<HTMLButtonElement | null>;
  open: boolean;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const [held, setHeld] = useState(open);
  const [grown, setGrown] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number; above: boolean } | null>(null);

  useEffect(() => {
    if (open) {
      setHeld(true);
      if (prefersReducedMotion()) {
        setGrown(true);
        return;
      }
      const frame = requestAnimationFrame(() => setGrown(true));
      return () => cancelAnimationFrame(frame);
    }
    setGrown(false);
    if (!held) return;
    if (prefersReducedMotion()) {
      setHeld(false);
      return;
    }
    const timer = window.setTimeout(() => setHeld(false), POP_MS);
    return () => window.clearTimeout(timer);
  }, [open, held]);

  useLayoutEffect(() => {
    const node = anchor.current;
    if (!held || !node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - 48));
      const need = counts.length * 24 + 12;
      const above = window.innerHeight - rect.bottom < need && rect.top > need + 16;
      const top = above ? rect.top - 6 : rect.bottom + 6;
      setPlace((current) =>
        current && current.left === left && current.top === top && current.above === above
          ? current
          : { left, top, above },
      );
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [held, counts.length, anchor]);

  if (!held || !place || counts.length === 0) return null;
  const touched = diff.additions > 0 || diff.deletions > 0;
  const reduce = prefersReducedMotion();
  const shift = place.above ? 5 : -5;
  return createPortal(
    <div
      id={id}
      role="tooltip"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="fixed z-50 w-max rounded-[10px] border border-ink/8 bg-inset shadow-[0_12px_32px_-12px_rgb(0_0_0/0.35)]"
      style={{
        left: place.left,
        top: place.above ? undefined : place.top,
        bottom: place.above ? window.innerHeight - place.top : undefined,
        maxWidth: `min(440px, calc(100vw - ${place.left}px - 12px))`,
        opacity: reduce || grown ? 1 : 0,
        transform: reduce || grown ? "translateY(0) scale(1)" : `translateY(${shift}px) scale(0.97)`,
        transformOrigin: place.above ? "bottom left" : "top left",
        transition: reduce ? "none" : `opacity ${POP_MS}ms ${POP_EASE}, transform ${POP_MS}ms ${POP_EASE}`,
      }}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== "opacity") return;
        if (!open) setHeld(false);
      }}
    >
      <div className="flex max-h-64 flex-col overflow-y-auto p-1 text-left text-[13px] leading-5">
        {counts.map((row) => (
          <div
            key={row.type}
            className="flex min-w-0 items-center gap-2 rounded-[6px] px-1.5 py-1 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none hover:bg-wash"
          >
            <Symbol name={row.icon} className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate text-ink">
              {finishedCountLine(row)}
              {row.detail ? <span className="text-muted"> · {row.detail}</span> : null}
            </span>
            {touched && countOwnsDiff(row, counts) ? (
              <LineChangeCounts additions={diff.additions} deletions={diff.deletions} />
            ) : null}
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function plainToolCount(rows: readonly { label: string }[]): number {
  let count = 0;
  for (const row of rows) if (!isSubagentLabel(row.label)) count += 1;
  return count;
}

function ToolTrailRows({
  rows,
  summary = "",
  counts = [],
  diff = { additions: 0, deletions: 0 },
  spinningLast = false,
  animateFrom = rows.length,
  trail,
  expanded: expandedOverride,
}: {
  rows: ReturnType<typeof foldToolTrailRows>;
  /** Folded summary once this batch is done. Empty while the line is still changing. */
  summary?: string;
  counts?: FinishedToolCount[];
  diff?: LineChange;
  spinningLast?: boolean;
  /** First row index that should fade in. Earlier rows render in place. */
  animateFrom?: number;
  trail: SubagentTrail;
  /** Pins the full or folded look. Omit to follow Appearance. */
  expanded?: boolean;
}) {
  const expandedPref = useExpandToolCalls();
  const folded = !(expandedOverride ?? expandedPref);
  const reduceMotion = useReducedMotion() ?? prefersReducedMotion();
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState<string[] | null>(null);
  useEffect(() => {
    if (!open) setFocus(null);
  }, [open]);
  const doneSummary = folded && !spinningLast ? summary : "";
  const running = folded && !doneSummary;
  // Only the live window moves. Finished history already has its own open animation.
  const smooth = running && !reduceMotion;
  const preview = collapsedToolRows(rows);
  const hiddenEarlier = running ? Math.max(0, plainToolCount(rows) - plainToolCount(preview)) : 0;
  const shown = !folded
    ? rows
    : doneSummary
      ? preview.filter((row) => isSubagentLabel(row.label))
      : open
        ? rows
        : preview;
  const rowKey = (row: (typeof shown)[number], index: number, lineOnly: boolean) =>
    lineOnly ? `tool-${rows.indexOf(row)}` : `${row.label}-${index}`;
  // Keys already painted. The first paint stays still; a call that arrives after that grows in.
  const mountedRows = useRef(false);
  const shownKeys = useRef(new Set<string>());
  const toolRows = shown.map((row, i) => {
    const lineOnly = folded && !isSubagentLabel(row.label);
    const key = rowKey(row, i, lineOnly);
    return (
      <ToolRowSlot
        key={key}
        collapse={smooth && lineOnly}
        appear={mountedRows.current && !shownKeys.current.has(key)}
        fade={!lineOnly && i >= animateFrom}
      >
        <ToolCallBlock
          label={row.label}
          change={row.change}
          detail={row.detail}
          openId={row.openId}
          children={row.children}
          lineOnly={lineOnly}
          trail={trail}
        />
      </ToolRowSlot>
    );
  });
  const earlierSeen = useRef(false);
  const earlierAppear = mountedRows.current && hiddenEarlier > 0 && !earlierSeen.current;
  // The collapsed live window is always the same few lines. Holding that height
  // keeps the waiting line, and everything under this trail, from jumping
  // while one call leaves and the next arrives.
  const lockedWindow =
    smooth && !open && hiddenEarlier > 0 && shown.every((row) => !isSubagentLabel(row.label));
  useEffect(() => {
    shownKeys.current = new Set(
      shown.map((row, i) => rowKey(row, i, folded && !isSubagentLabel(row.label))),
    );
    earlierSeen.current = hiddenEarlier > 0;
    mountedRows.current = true;
  });
  return (
    <div className="mb-3 min-w-0 max-w-full" aria-label="Tool activity">
      <div>
        {doneSummary ? (
          <FinishedToolLine
            text={doneSummary}
            counts={counts}
            diff={diff}
            open={open}
            focus={focus}
            onFocus={setFocus}
            onToggle={() => setOpen((value) => !value)}
          />
        ) : null}
        {doneSummary ? (
          <ToolCallBody show={open}>
            {() => (
              <div className="mt-0.5 ml-[11px] border-l border-line/60 pl-2.5">
                {rows.map((row, i) =>
                  isSubagentLabel(row.label) ? null : (
                    <FocusedToolRow key={`${row.label}-${i}`} label={row.label} focus={focus}>
                      <ToolCallBlock
                        label={row.label}
                        change={row.change}
                        detail={row.detail}
                        openId={row.openId}
                        children={row.children}
                        child
                        focused={focus != null && toolMatchesChip(row.label, focus)}
                        trail={trail}
                      />
                    </FocusedToolRow>
                  ),
                )}
              </div>
            )}
          </ToolCallBody>
        ) : null}
        <div className={doneSummary && shown.length ? "mt-1" : undefined}>
          <AnimatePresence initial={false}>
            {hiddenEarlier > 0 ? (
              <ToolRowSlot key="earlier" collapse={smooth} appear={earlierAppear} fade={false}>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-label={open ? "Show the latest tool calls" : `Show ${hiddenEarlier} earlier tool calls`}
                  onClick={() => setOpen((value) => !value)}
                  className="flex items-center gap-2 py-0.5 text-left text-[13px] leading-5 text-muted/80 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none hover:text-ink"
                >
                  <Symbol
                    name="chevron.right"
                    className={`size-3 shrink-0 transition-transform duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
                      open ? "rotate-90" : ""
                    }`}
                  />
                  <span className="tabular-nums">{open ? "Show latest" : `${hiddenEarlier} earlier`}</span>
                </button>
              </ToolRowSlot>
            ) : null}
          </AnimatePresence>
          {lockedWindow ? (
            <div
              className="relative shrink-0 overflow-hidden"
              style={{ height: `${shown.length * 1.25}rem` }}
            >
              <AnimatePresence initial={false}>{toolRows}</AnimatePresence>
            </div>
          ) : smooth ? (
            <AnimatePresence initial={false}>{toolRows}</AnimatePresence>
          ) : (
            toolRows
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Live tool rows grow and collapse on a grid track.
 * Enter and leave start on the same frame, so a full window stays the same
 * height instead of dipping while one row waits on the next.
 */
function ToolRowSlot({
  collapse,
  appear,
  fade,
  children,
}: {
  /** Folded line while the turn is running. Enter and exit change height. */
  collapse: boolean;
  /** False for rows already on screen, including the first paint of a chat. */
  appear: boolean;
  /** Subagent cards and the expanded trail fade instead of growing. */
  fade: boolean;
  children: ReactNode;
}) {
  const present = useIsPresent();
  const [grown, setGrown] = useState(!appear);
  useLayoutEffect(() => {
    if (!collapse) return;
    if (!present) {
      if (!grown) return;
      const frame = requestAnimationFrame(() => setGrown(false));
      return () => cancelAnimationFrame(frame);
    }
    if (grown) return;
    const frame = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(frame);
  }, [collapse, present, grown]);

  if (!collapse) {
    return (
      <motion.div
        className="min-w-0 max-w-full"
        initial={fade ? { opacity: 0, y: 6 } : false}
        animate={{ opacity: 1, y: 0 }}
        transition={REVEAL}
      >
        {children}
      </motion.div>
    );
  }

  // `present` is already false on the exit render. Following it here would
  // collapse the leaving row a frame before the arriving one starts to open.
  const open = grown;
  return (
    <motion.div
      className={`grid min-w-0 max-w-full transition-[grid-template-rows] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
      }`}
      initial={appear ? { opacity: 0 } : false}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={REVEAL}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </motion.div>
  );
}

function wrapsToolLabel(label: string): boolean {
  return toolTrailKind(label) === "Search";
}

function ToolMark({ label, pinned = false }: { label: string; pinned?: boolean }) {
  return (
    <Symbol
      name={toolTrailTypeIcon(toolTrailKind(label))}
      className={`size-3 shrink-0 text-muted/80 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover:text-ink ${
        !pinned && wrapsToolLabel(label) ? "mt-1" : ""
      }`}
    />
  );
}

const VERB =
  "transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";

/** The action stays darker than the path, so a list of reads does not look like one sentence. */
function ToolLabel({ label, single = false, hug = false }: { label: string; single?: boolean; hug?: boolean }) {
  const parts = toolTrailParts(label);
  // A search detail grows with flex-1. On a hugged row that stretches the hover to the column.
  const wrap = !single && !hug && wrapsToolLabel(label) && Boolean(parts.detail);
  if (!parts.detail) {
    return <span className={`tool-verb min-w-0 truncate text-ink/75 ${VERB}`}>{parts.verb}</span>;
  }
  return (
    <span className={`flex min-w-0 gap-1.5 ${wrap ? "flex-1 items-start" : "items-baseline"}`}>
      <span className={`tool-verb shrink-0 text-ink/75 ${VERB}`}>{parts.verb}</span>
      <span className={wrap ? "min-w-0 flex-1 break-words text-muted/80" : "min-w-0 truncate text-muted/80"}>
        {parts.detail}
      </span>
    </span>
  );
}

/**
 * The line already on screen when this chat opens stays put.
 * A folded label that changes while the turn is running rises into place,
 * and the row eases to the new height instead of blinking blank.
 */
function ToolLine({ label }: { label: string }) {
  const reduce = useReducedMotion() ?? prefersReducedMotion();
  const wrap = wrapsToolLabel(label);
  const frame = useRef<HTMLSpanElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [ease, setEase] = useState(false);

  useLayoutEffect(() => {
    if (reduce) return;
    const node = frame.current;
    if (!node) return;
    const measure = () => {
      const next = Math.ceil(node.getBoundingClientRect().height);
      // A row can mount inside a closed slot. Don't lock the line to that empty box.
      if (next <= 0) return;
      setHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const id = requestAnimationFrame(() => setEase(true));
    return () => {
      cancelAnimationFrame(id);
      observer.disconnect();
    };
  }, [reduce]);

  return (
    <span
      className={`block min-w-0 max-w-full ${wrap ? "flex-1" : ""} ${
        ease ? "overflow-hidden transition-[height] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)]" : ""
      }`}
      style={ease && height != null ? { height } : undefined}
    >
      <span ref={frame} className="grid min-w-0">
        {reduce ? (
          <ToolLabel label={label} single />
        ) : (
          <RiseSwap value={label} className="col-start-1 row-start-1 min-w-0" render={toolLineLabel} />
        )}
      </span>
    </span>
  );
}

function toolLineLabel(label: string) {
  return <ToolLabel label={label} single />;
}

/** Dims a row that is not in the hovered summary category. */
function FocusedToolRow({
  label,
  focus,
  children,
}: {
  label: string;
  focus: string[] | null;
  children: ReactNode;
}) {
  const dim = focus != null && !toolMatchesChip(label, focus);
  return (
    <div
      className={`transition-opacity duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        dim ? "opacity-30" : "opacity-100"
      }`}
    >
      {children}
    </div>
  );
}

function ToolCallBlock({
  label,
  change,
  detail,
  openId = "",
  children = [],
  counts = true,
  lineOnly = false,
  child = false,
  focused = false,
  trail,
}: {
  label: string;
  change: ToolFileChange | null;
  detail: string;
  openId?: string;
  children?: ToolTrailRow[];
  /** Child calls keep their own diff, but the parent already shows the total. */
  counts?: boolean;
  /** Folded live trail. One line, no diff or command body. */
  lineOnly?: boolean;
  /** A row under an expanded call. Its hover hugs the label instead of the column. */
  child?: boolean;
  /** The summary category that owns this row is hovered. */
  focused?: boolean;
  trail?: SubagentTrail;
}) {
  if (isSubagentLabel(label)) {
    return (
      <SubagentConversationCard
        title={subagentCardTitle(label)}
        model={trail?.model ?? ""}
        modelName={trail?.modelName ?? ""}
        openId={openId}
        running={Boolean(openId && trail?.runningOpenIds?.has(openId))}
        activity={openId ? trail?.runs?.[openId]?.activity ?? "" : ""}
        startedAt={openId ? trail?.runs?.[openId]?.startedAt ?? 0 : 0}
        onOpen={trail?.onOpen}
      />
    );
  }
  return (
    <ExpandableToolCall
      label={label}
      change={change}
      detail={detail}
      children={children}
      counts={counts}
      lineOnly={lineOnly}
      child={child}
      focused={focused}
      trail={trail}
    />
  );
}

function ExpandableToolCall({
  label,
  change,
  detail,
  children = [],
  counts = true,
  lineOnly = false,
  child = false,
  focused = false,
  trail,
}: {
  label: string;
  change: ToolFileChange | null;
  detail: string;
  children?: ToolTrailRow[];
  counts?: boolean;
  lineOnly?: boolean;
  /** A row under an expanded call. Its hover hugs the label instead of the column. */
  child?: boolean;
  /** The summary category that owns this row is hovered. */
  focused?: boolean;
  trail?: SubagentTrail;
}) {
  const hasDiff = change != null && (change.added.length > 0 || change.removed.length > 0);
  const [expandEdits, setExpandEditsOn] = useState(() => loadExpandEdits());
  const command = detail.trim();
  const searching = label.startsWith("Web search");
  const nested = children.length > 0;
  const [open, setOpen] = useState(() => nested || searching || (hasDiff && expandEdits));
  const canOpen = !lineOnly && (nested || hasDiff || command.length > 0);
  const show = open && canOpen;

  useEffect(() => subscribePrefs(() => setExpandEditsOn(loadExpandEdits())), []);
  useEffect(() => {
    if (nested) return;
    if (searching) {
      if (command) setOpen(true);
      return;
    }
    if (!hasDiff) return;
    setOpen(expandEdits);
  }, [expandEdits, hasDiff, nested, searching, command]);
  return (
    <div>
      <button
        type="button"
        tabIndex={canOpen ? undefined : -1}
        aria-expanded={canOpen ? show : undefined}
        onClick={() => {
          if (canOpen) setOpen((value) => !value);
        }}
        className={`group min-w-0 gap-2 rounded-[6px] px-1 text-left text-[13px] leading-5 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none hover:bg-wash hover:[&_.tool-verb]:text-ink ${
          child ? "inline-flex w-max max-w-full" : "-mx-1 flex w-[calc(100%+0.5rem)]"
        } ${
          lineOnly
            ? "h-5 items-center overflow-hidden"
            : wrapsToolLabel(label)
              ? "items-start"
              : "items-center"
        } ${focused ? "bg-wash-strong [&_.tool-verb]:text-ink" : ""} ${canOpen ? "cursor-pointer" : "cursor-default"}`}
      >
        <ToolMark label={label} pinned={lineOnly} />
        {lineOnly ? (
          <ToolLine label={label} />
        ) : (
          <ToolLabel label={label} hug={child} />
        )}
        {counts && change && (change.additions > 0 || change.deletions > 0) ? (
          <LineChangeCounts additions={change.additions} deletions={change.deletions} />
        ) : null}
      </button>
      {canOpen ? (
        <ToolCallBody show={show}>
          {() =>
            nested ? (
              <ToolCallTree rows={children} trail={trail} />
            ) : (
              <div className="mt-0.5 mb-1 ml-5 min-w-0">
                {hasDiff && change ? <InlineEditDiff change={change} /> : <ToolDetail text={command} />}
              </div>
            )
          }
        </ToolCallBody>
      ) : null}
    </div>
  );
}

const TOOL_BODY_MS = 220;

/**
 * The detail stays unmounted while the row is closed. A chat that writes a project
 * otherwise keeps every file's diff in the hidden panel, and the window stops keeping up.
 * Grid rows grow it without padding the header, so the title does not jump.
 */
function ToolCallBody({ show, children }: { show: boolean; children: () => ReactNode }) {
  const [held, setHeld] = useState(show);
  const [grown, setGrown] = useState(show);
  useEffect(() => {
    if (show) {
      setHeld(true);
      const frame = requestAnimationFrame(() => setGrown(true));
      return () => cancelAnimationFrame(frame);
    }
    setGrown(false);
    if (!held) return;
    const timer = window.setTimeout(() => setHeld(false), TOOL_BODY_MS);
    return () => window.clearTimeout(timer);
  }, [show, held]);
  if (!held) return null;
  return (
    <div
      className={`grid transition-[grid-template-rows,opacity] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        grown ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
      }`}
      inert={!show}
      aria-hidden={!show}
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== "grid-template-rows") return;
        if (!show) setHeld(false);
      }}
    >
      <div className="min-h-0 overflow-hidden">{children()}</div>
    </div>
  );
}

/** Calls on one file, drawn under the file with a trunk and a branch per call. */
function ToolCallTree({ rows, trail }: { rows: ToolTrailRow[]; trail?: SubagentTrail }) {
  return (
    <div className="relative mt-0.5 mb-1 ml-[5px] border-l border-line/70 pl-3">
      {rows.map((row, i) => (
        <div key={`${row.label}-${i}`} className="relative">
          <span className="absolute top-[10px] -left-3 h-px w-2.5 bg-line/70" aria-hidden />
          <ToolCallBlock
            label={row.label}
            change={row.change}
            detail={row.detail}
            openId={row.openId}
            counts={false}
            child
            trail={trail}
          />
        </div>
      ))}
    </div>
  );
}

/** Combined additions and deletions, shown once on the edit that owns the file. */
function LineChangeCounts({ additions, deletions }: LineChange) {
  return (
    <span className="flex shrink-0 items-baseline gap-1 font-mono text-[11px] leading-none tabular-nums">
      {additions > 0 ? <span className="text-ok">+{additions}</span> : null}
      {deletions > 0 ? <span className="text-err">-{deletions}</span> : null}
    </span>
  );
}






