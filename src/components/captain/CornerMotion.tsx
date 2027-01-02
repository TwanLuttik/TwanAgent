import { Children, cloneElement, createContext, isValidElement, memo, useContext, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useFoldMotion, usePresence, useSwap } from "../../hooks/useCornerMotion";
import type { Plan } from "../../lib/captain-cards";
import type { PlanView, StepState } from "../../lib/captain-progress";
import { cn } from "../../lib/cn";
import { BAR, plainState, StepGlyph } from "./PlanCard";

const never = () => false;
/** Whether the card around this may animate. */
export const MovesCtx = createContext<() => boolean>(never);

type FoldProps = { as?: "div" | "li"; children: ReactNode; className?: string; /** Set by `Presence`. */ enters?: boolean; leaving?: boolean };

/** Content that arrives with the card stays put. Later arrivals ease in. Children are keyed `Fold`s. */
export function Presence({ children }: { children: ReactNode }) {
  const next: { key: string; node: ReactElement<FoldProps> }[] = [];
  for (const child of Children.toArray(children)) if (isValidElement<FoldProps>(child)) next.push({ key: String(child.key), node: child });
  return usePresence(next).map((row) => cloneElement(row.node, { key: row.key, enters: row.enters, leaving: row.leaving }));
}

/** Grows in and folds away. Clips only while moving, so focus rings show at rest. */
export const Fold = memo(function Fold({ as: Tag = "div", children, className, enters = false, leaving = false }: FoldProps) {
  const moves = useContext(MovesCtx);
  const box = useRef<HTMLElement | null>(null);
  const [enter] = useState(() => enters && moves());
  useFoldMotion(box, enter, leaving);
  return (
    <Tag ref={box as never} inert={leaving} className={cn("flow-root", className)}>
      {children}
    </Tag>
  );
});

/** Fades a line in when what it says changes. */
export function Swap({ value, children, className, pop = false }: { value: string; children: ReactNode; className?: string; pop?: boolean }) {
  const count = useSwap(value, useContext(MovesCtx));
  return (
    <span key={count} className={count ? cn(className, pop ? "corner-pop" : "corner-swap") : className}>
      {children}
    </span>
  );
}

export const Glyph = memo(function Glyph({ state, className = "size-3" }: { state: StepState; className?: string }) {
  // Working and checking share a spinner.
  const look = state === "checking" ? "working" : state;
  return (
    <Swap value={look} pop className="flex shrink-0 items-center justify-center">
      <StepGlyph state={state} className={className} />
    </Swap>
  );
});

export function FadeIn({ children, className }: { children: ReactNode; className?: string }) {
  const moves = useContext(MovesCtx);
  const [enter] = useState(moves);
  return <span className={enter ? cn(className, "corner-fade") : className}>{children}</span>;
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
