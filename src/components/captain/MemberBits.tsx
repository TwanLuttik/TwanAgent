import { useEffect, useState, type ReactNode } from "react";
import type { TeamMember, TeamMemberStatus } from "../../lib/captain";
import { cn } from "../../lib/cn";
import { formatMessageTime } from "../../lib/relative-time";
import { tip } from "../../lib/tooltip";
import { Symbol } from "../Symbol";
import { IconButton } from "../ui";

export function memberFace(role: string): { letter: string; className: string } {
  const name = role.trim().toLowerCase();
  if (name === "scout") return { letter: "S", className: "bg-ok/15 text-ok" };
  if (name === "builder") return { letter: "B", className: "bg-warn/15 text-warn" };
  if (name === "tester") return { letter: "T", className: "bg-[color-mix(in_srgb,color-mix(in_srgb,var(--color-accent),var(--color-err))_15%,transparent)] text-[color-mix(in_srgb,var(--color-accent),var(--color-err))]" };
  if (name === "reviewer") return { letter: "R", className: "bg-accent/15 text-accent" };
  return { letter: role.trim().slice(0, 1).toUpperCase() || "T", className: "bg-inset text-ink" };
}

export const STATUS_DOT: Record<TeamMemberStatus, string> = {
  working: "bg-ok",
  "needs you": "bg-warn",
  done: "bg-muted/50",
  stopped: "bg-err",
  waiting: "bg-muted/40",
};

export function MemberMark({ member, large = false, small = false, status }: { member: Pick<TeamMember, "role" | "roleLabel">; large?: boolean; small?: boolean; status?: TeamMemberStatus }) {
  const face = memberFace(member.role || member.roleLabel);
  return (
    <span aria-hidden className="relative flex shrink-0">
      <span
        className={cn(
          "flex items-center justify-center leading-none font-semibold",
          large ? "size-9 rounded-[10px] text-[15px]" : small ? "size-5 rounded-[5px] text-[11px]" : "size-6 rounded-[6px] text-[12px]",
          face.className,
        )}
      >
        {face.letter}
      </span>
      {status === "working" || status === "needs you" ? (
        <span className={cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-canvas", STATUS_DOT[status])} />
      ) : null}
    </span>
  );
}

export function stampLabel(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const time = formatMessageTime(iso);
  const date = new Date(then);
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`.trim();
}

/** Flat icon control with the shared tooltip. */
export function MemberIcon({
  icon,
  label,
  keys,
  side = "bottom",
  onClick,
  disabled,
  pressed,
  className,
  iconClass = "size-3.5",
}: {
  icon: string;
  label: string;
  keys?: string;
  side?: "top" | "bottom" | "left";
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  className?: string;
  iconClass?: string;
}) {
  return (
    <IconButton
      tone="flat"
      label={label}
      title=""
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(pressed && "bg-wash-strong text-ink!", className)}
      {...tip(label, { keys, side })}
    >
      <Symbol name={icon} className={iconClass} />
    </IconButton>
  );
}

export function CopyIcon({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <MemberIcon
      icon={copied ? "checkmark" : "doc.on.doc"}
      label={copied ? "Copied" : label}
      side="left"
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
    />
  );
}

export function SectionHead({ title, count, children }: { title: string; count?: ReactNode; children?: ReactNode }) {
  return (
    <div className="-mr-1.5 mb-1.5 flex min-h-7 items-center gap-1.5">
      <h3 className="m-0 text-[12px] font-medium text-ink">{title}</h3>
      {count !== undefined && count !== "" ? <span className="min-w-0 truncate text-[12px] text-muted tabular-nums">{count}</span> : null}
      <span className="flex-1" />
      {children}
    </div>
  );
}
