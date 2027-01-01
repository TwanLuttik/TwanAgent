import { memo, type ReactNode } from "react";
import { permissionLook, stepType, templateParts, trackFit, trackStates, type MacroRun, type MacroRunStatus, type MacroStepStatus } from "../../lib/captain-macros";
import type { StepState } from "../../lib/captain-progress";
import { cn } from "../../lib/cn";
import { tip } from "../../lib/tooltip";
import { Symbol } from "../Symbol";
import { controlTransition } from "../ui/styles";
import { StepGlyph } from "./PlanCard";

export const MACRO_ICON = "bolt";

export const MACRO_FIELD = cn(
  "h-8 w-full min-w-0 rounded-[8px] bg-ink/[0.05] px-2.5 text-[12.5px] text-ink outline-none placeholder:text-muted hover:bg-ink/[0.08] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);
export const MACRO_AREA = cn(
  "block w-full resize-y rounded-[10px] bg-ink/[0.05] px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none placeholder:text-muted hover:bg-ink/[0.07] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);

export const AI_TEXT = "text-(--macro-ai)";
export const AI_FILL = "bg-(--macro-ai-fill)";

const TONES = { "": "bg-ink/[0.06] text-ink/70", ai: cn(AI_FILL, AI_TEXT, "font-medium"), warn: "bg-warn/15 text-warn" };

export function MacroTag({ icon, tone = "", children, title }: { icon?: string; tone?: keyof typeof TONES; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={cn("inline-flex h-[19px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[11px] leading-none whitespace-nowrap", TONES[tone])}>
      {icon ? <Symbol name={icon} className="size-3 shrink-0" /> : null}
      {children}
    </span>
  );
}

export function StepTag({ type }: { type: string }) {
  const kind = stepType(type);
  return (
    <MacroTag icon={kind.icon} tone={type === "ai" ? "ai" : ""}>
      {kind.label}
    </MacroTag>
  );
}

export function PermissionTags({ names }: { names: readonly string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {names.map((name) => (
        <MacroTag key={name} {...permissionLook(name)}>
          {name}
        </MacroTag>
      ))}
    </div>
  );
}

export function MacroTile({ icon = MACRO_ICON, tone = "accent", small = false }: { icon?: string; tone?: "accent" | "ai" | "plain"; small?: boolean }) {
  const look = tone === "ai" ? cn(AI_FILL, AI_TEXT) : tone === "plain" ? "bg-ink/[0.07] text-ink/75" : "bg-accent/15 text-accent";
  return (
    <span className={cn("flex shrink-0 items-center justify-center", small ? "size-7 rounded-[8px]" : "size-8 rounded-[9px]", look)}>
      <Symbol name={icon} className={small ? "size-3.5" : "size-4"} />
    </span>
  );
}

/** Text with its `{variables}` marked. */
export function Template({ text }: { text: string }) {
  return (
    <>
      {templateParts(text).map((part, i) =>
        part.variable ? (
          <code key={i} className="rounded-[4px] bg-ink/10 px-1 font-mono text-[0.9em]">
            {part.text}
          </code>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  );
}

const STATE: Record<MacroStepStatus | MacroRunStatus, StepState> = {
  pending: "todo",
  running: "working",
  waiting: "waiting",
  done: "done",
  skipped: "skipped",
  failed: "failed",
  stopped: "stopped",
  interrupted: "failed",
  declined: "skipped",
};

export const MacroGlyph = ({ status, className }: { status: MacroStepStatus | MacroRunStatus; className?: string }) => <StepGlyph state={STATE[status] ?? "todo"} className={className} />;

const BAR: Record<MacroStepStatus, string> = {
  pending: "bg-ink/10",
  running: "bg-accent",
  done: "bg-ok",
  skipped: "bg-ink/25",
  failed: "bg-err",
  stopped: "bg-ink/35",
  interrupted: "bg-err",
};

export function MacroBar({ steps, label, mini = false }: { steps: readonly { status: MacroStepStatus }[]; label: string; mini?: boolean }) {
  const joined = mini && steps.length > 10;
  const done = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  return (
    <span role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done} className={cn("flex", mini ? "h-[3px] w-14 shrink-0" : "h-1", joined ? "overflow-hidden rounded-full" : "gap-[3px]")}>
      {steps.map((s, i) => (
        <span key={i} className={cn("flex-1 transition-colors duration-300", !joined && "rounded-full", BAR[s.status] ?? BAR.pending)} />
      ))}
    </span>
  );
}

const SAID: Record<MacroStepStatus, string> = { pending: "Pending", running: "Running", done: "Done", skipped: "Skipped", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted" };

const MARK: Partial<Record<MacroStepStatus, string>> = { done: "checkmark", failed: "xmark", interrupted: "xmark" };

function TrackNode({ state, hint }: { state: MacroStepStatus; hint?: Record<string, string | undefined> }) {
  const mark = MARK[state];
  return (
    <span className="macro-node" data-state={state} {...hint}>
      {mark ? <Symbol name={mark} className="size-full" /> : null}
    </span>
  );
}

type TrackProps = { steps: MacroRun["steps"]; status: MacroRunStatus; label: string };

/** A node per step when they fit, otherwise a segmented bar. */
export const MacroTrack = memo(
  function MacroTrack({ steps, status, label }: TrackProps) {
    const states = trackStates({ steps, status });
    const fit = trackFit(states.length);
    const passed = states.filter((s) => s === "done" || s === "skipped").length;
    const hint = (i: number) => tip(steps[i].title, { detail: `Step ${i + 1} · ${SAID[states[i]] ?? states[i]}`, side: "top" });
    return (
      <span className="macro-track" data-fit={fit} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={states.length} aria-valuenow={passed}>
        {fit === "never" ? null : (
          <span className="macro-nodes">
            {states.map((s, i) => (
              <span key={i} className="macro-hop" data-passed={s === "done" || s === "skipped" ? "" : undefined}>
                <TrackNode state={s} hint={hint(i)} />
              </span>
            ))}
          </span>
        )}
        {fit === "always" ? null : (
          <span className="macro-condensed">
            {states.length > 1 ? <TrackNode state={passed ? "done" : "pending"} /> : null}
            <span className="macro-segs" data-tight={states.length > 24 ? "" : undefined}>
              {states.map((s, i) => (
                <span key={i} className="macro-seg" data-state={s} {...hint(i)} />
              ))}
            </span>
            <TrackNode state={status === "done" ? "done" : "pending"} />
          </span>
        )}
      </span>
    );
  },
  (a, b) => a.status === b.status && a.label === b.label && a.steps.length === b.steps.length && a.steps.every((s, i) => s.status === b.steps[i].status && s.title === b.steps[i].title),
);
