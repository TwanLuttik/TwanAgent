import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "../../lib/cn";
import { compactDiffCount, splitGitPath, type StageState } from "../../lib/git-pane";
import { FileIcon } from "../FileIcon";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";

export function GitLineStats({ additions, deletions, compact = false }: { additions: number; deletions: number; compact?: boolean }) {
  if (additions <= 0 && deletions <= 0) return null;
  const parts = [
    additions > 0 ? `+${additions}` : "",
    deletions > 0 ? `-${deletions}` : "",
  ].filter(Boolean);
  const show = compact ? compactDiffCount : String;
  return (
    <span
      className={cn(
        "flex shrink-0 items-baseline leading-none tabular-nums",
        compact ? "gap-1 text-[11px]" : "gap-1.5 font-mono text-[11px]",
      )}
      title={parts.join(" ")}
    >
      {additions > 0 ? <span className="text-ok">+{show(additions)}</span> : null}
      {deletions > 0 ? <span className="text-err">−{show(deletions)}</span> : null}
    </span>
  );
}

export function relativeCommitTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.round(days / 7);
  if (weeks < 8) return `${weeks}w`;
  const months = Math.round(days / 30);
  if (months < 18) return `${months}mo`;
  return `${Math.round(days / 365)}y`;
}

export function statusMark(status: string): string {
  if (status === "added" || status === "untracked") return "A";
  if (status === "deleted") return "D";
  if (status === "renamed") return "R";
  if (status === "conflict") return "!";
  return "M";
}

export function statusTone(status: string): string {
  if (status === "added" || status === "untracked") return "text-ok";
  if (status === "deleted" || status === "conflict") return "text-err";
  if (status === "renamed") return "text-accent";
  return "text-warn";
}

export function statusChip(status: string): string {
  if (status === "added" || status === "untracked") return "bg-ok/15 text-ok";
  if (status === "deleted" || status === "conflict") return "bg-err/15 text-err";
  if (status === "renamed") return "bg-accent/15 text-accent";
  return "bg-warn/15 text-warn";
}

/* index.css sets `font: inherit` on controls, so sizes live on an inner span. */
const pressable = cn("flex cursor-pointer items-center disabled:cursor-default", controlTransition, focusRing);

/** Filled, borderless input. */
export const gitFieldClass = cn(
  "block w-full min-w-0 rounded-[8px] bg-wash px-2.5 py-1.5 text-ink outline-none placeholder:text-muted/70 focus:bg-wash-strong focus:ring-1 focus:ring-ink/15 disabled:opacity-60",
  controlTransition,
);

export function GitIconButton({
  label,
  icon,
  on = false,
  danger = false,
  small = false,
  busy = false,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  icon: string;
  on?: boolean;
  danger?: boolean;
  small?: boolean;
  busy?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      {...props}
      aria-label={props["aria-label"] ?? label}
      title={props.title ?? label}
      className={cn(
        pressable,
        "shrink-0 justify-center rounded-[6px] disabled:opacity-40",
        small ? "size-[22px]" : "size-7",
        on ? "bg-wash-strong text-ink" : danger ? "text-muted hover:bg-err/10 hover:text-err" : "text-muted hover:bg-wash hover:text-ink",
        className,
      )}
    >
      {busy ? <GitSpinner /> : <Symbol name={icon} className={small ? "size-3" : "size-3.5"} />}
    </button>
  );
}

export function GitButton({
  primary = false,
  icon,
  className,
  children,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; icon?: string; children: ReactNode }) {
  return (
    <button
      type={type}
      {...props}
      className={cn(
        pressable,
        "h-7 justify-center gap-1.5 rounded-[8px] px-2.5",
        primary
          ? "bg-accent text-on-accent hover:bg-accent-hover disabled:bg-wash disabled:text-muted"
          : "text-muted hover:bg-wash hover:text-ink disabled:opacity-40",
        className,
      )}
    >
      {icon ? <Symbol name={icon} className="size-3.5" /> : null}
      <span className={cn("min-w-0 truncate text-[12px]", primary && "font-medium")}>{children}</span>
    </button>
  );
}

export function GitSpinner() {
  return <span aria-hidden className="size-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current/30 border-t-current" />;
}

export function StageCheck({
  state,
  label,
  title,
  disabled,
  onToggle,
}: {
  state: StageState;
  label: string;
  title: string;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "some" ? "mixed" : state === "all"}
      aria-label={label}
      title={title}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) onToggle();
      }}
      className={cn(pressable, "group/check size-[22px] shrink-0 justify-center rounded-[6px]")}
    >
      <span
        className={cn(
          "flex size-3.5 items-center justify-center rounded-[4px] border",
          controlTransition,
          state === "none" ? "border-muted/55 group-hover/check:border-ink" : "border-accent bg-accent text-on-accent group-hover/check:bg-accent-hover",
        )}
      >
        {state === "all" ? <Symbol name="checkmark.thick" className="size-2.5 [&_path]:stroke-[3.5]" /> : null}
        {state === "some" ? <span className="h-0.5 w-2 rounded-full bg-current" /> : null}
      </span>
    </button>
  );
}

/** File name first, so a narrow pane keeps the part that tells files apart. */
export function GitPathLabel({
  path,
  folder = true,
  deleted = false,
  small = false,
}: {
  path: string;
  folder?: boolean;
  deleted?: boolean;
  small?: boolean;
}) {
  const { dir, name } = splitGitPath(path);
  return (
    <>
      {small ? null : (
        <span className="flex shrink-0 text-muted @max-[15rem]:hidden">
          <FileIcon name={name} />
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className={cn("max-w-full shrink-0 truncate", small ? "text-[12px]" : "text-[13px]", deleted ? "text-muted line-through" : small ? "text-ink/90" : "text-ink")}>{name}</span>
        {folder && dir ? <span className={cn("min-w-0 truncate text-muted/80", small ? "text-[11px]" : "text-[12px]")}>{dir}</span> : null}
      </span>
    </>
  );
}

export function GitStatus({ status }: { status: string }) {
  return (
    <span title={status === "untracked" ? "new" : status} className={cn("w-3 shrink-0 text-center text-[11px] font-semibold", statusTone(status))}>
      {statusMark(status)}
    </span>
  );
}

export function GitEmpty({ icon, title, children }: { icon: string; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 pt-12 text-center">
      <Symbol name={icon} weight="regular" className="size-6 text-muted/60" />
      <p className="mt-3 text-[13px] font-medium text-ink/85">{title}</p>
      {children ? <p className="mt-1 text-[12px] leading-relaxed text-muted">{children}</p> : null}
    </div>
  );
}
