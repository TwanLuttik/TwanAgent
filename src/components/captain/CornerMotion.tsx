import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { createContext, memo, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { reducedMotion } from "../../hooks/useCornerCard";
import { markFlow, useSwap } from "../../hooks/useCornerMotion";
import type { Plan } from "../../lib/captain-cards";
import { CORNER_EASE, CORNER_FADE, CORNER_MOVE } from "../../lib/captain-corner-motion";
import type { PlanView, StepState } from "../../lib/captain-progress";
import { cn } from "../../lib/cn";
import { BAR, plainState, StepGlyph } from "./PlanCard";

const never = () => false;
/** Whether the card around this may animate. */
export const MovesCtx = createContext<() => boolean>(never);

const MOVE = { duration: CORNER_MOVE, ease: CORNER_EASE };
const SHUT = { height: 0, opacity: 0 };
const OPEN = { height: "auto", opacity: 1 };
const GONE = { opacity: 0, transition: { duration: 0 } };

/** Content that arrives with the card stays put. Later arrivals ease in. */
export function Presence({ children }: { children: ReactNode }) {
  return <AnimatePresence initial={false}>{children}</AnimatePresence>;
}

/** Grows in and folds away. Clips only while moving, so focus rings show at rest. */
export function Fold({ as = "div", children, className }: { as?: "div" | "li"; children: ReactNode; className?: string }) {
  const moves = useContext(MovesCtx);
  const present = useIsPresent();
  const box = useRef<HTMLElement | null>(null);
  const [moving, setMoving] = useState(false);
  const [enter] = useState(moves);
  useLayoutEffect(() => {
    if (!present) markFlow(box.current);
  }, [present]);
  const Tag = as === "li" ? motion.li : motion.div;
  return (
    <Tag
      ref={box as never}
      initial={enter ? SHUT : false}
      animate={OPEN}
      exit={reducedMotion() ? GONE : SHUT}
      transition={reducedMotion() ? { duration: 0 } : MOVE}
      onAnimationStart={() => {
        markFlow(box.current);
        setMoving(true);
      }}
      onAnimationComplete={() => setMoving(false)}
      inert={!present}
      className={cn("flow-root", (moving || !present) && "overflow-hidden", className)}
    >
      {children}
    </Tag>
  );
}

/** Fades a line in when what it says changes. */
export function Swap({ value, children, className, pop = false }: { value: string; children: ReactNode; className?: string; pop?: boolean }) {
  const count = useSwap(value, useContext(MovesCtx));
  return (
    <motion.span
      key={count}
      initial={count ? (pop ? { opacity: 0, scale: 0.6 } : { opacity: 0, y: 3 }) : false}
      animate={pop ? { opacity: 1, scale: 1 } : { opacity: 1, y: 0 }}
      transition={{ duration: count ? CORNER_MOVE : 0, ease: CORNER_EASE }}
      className={className}
    >
      {children}
    </motion.span>
  );
}

export function Glyph({ state, className = "size-3" }: { state: StepState; className?: string }) {
  // Working and checking share a spinner.
  const look = state === "checking" ? "working" : state;
  return (
    <Swap value={look} pop className="flex shrink-0 items-center justify-center">
      <StepGlyph state={state} className={className} />
    </Swap>
  );
}

export function FadeIn({ children, className }: { children: ReactNode; className?: string }) {
  const moves = useContext(MovesCtx);
  const [enter] = useState(moves);
  return (
    <motion.span initial={enter ? { opacity: 0 } : false} animate={{ opacity: 1 }} transition={{ duration: CORNER_FADE, ease: CORNER_EASE }} className={className}>
      {children}
    </motion.span>
  );
}

/** `PlanBar` whose finished steps fill from the left. */
export const CornerBar = memo(function CornerBar({ plan, view }: { plan: Plan; view?: PlanView }) {
  const joined = plan.steps.length > 16;
  return (
    <span className={cn("flex h-1", joined ? "overflow-hidden rounded-full" : "gap-0.5")} role="progressbar" aria-label={plan.title} aria-valuemin={0} aria-valuemax={plan.steps.length} aria-valuenow={plan.done}>
      {plan.steps.map((step, i) => {
        const state = view?.steps[i]?.state ?? plainState(step, true);
        return <span key={i} data-done={state === "done" ? "" : undefined} className={cn("corner-seg flex-1", !joined && "rounded-full", BAR[state === "done" ? "working" : state])} />;
      })}
    </span>
  );
});
