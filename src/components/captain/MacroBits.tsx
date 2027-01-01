import type { ReactNode } from "react";
import { permissionLook, stepType, templateParts, type MacroRunStatus, type MacroStepStatus } from "../../lib/captain-macros";
import type { StepState } from "../../lib/captain-progress";
import { cn } from "../../lib/cn";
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
