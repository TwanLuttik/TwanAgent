import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ProjectMark } from "../../components/ProjectMark";
import { Symbol } from "../../components/Symbol";
import { IconButton } from "../../components/ui/button";
import { useInnerEscape } from "../../components/ui/dialog";
import { controlTransition } from "../../components/ui/styles";
import { isMacOS, isWindows } from "../../components/WindowButtons";
import { cn } from "../../lib/cn";
import * as api from "../../lib/tauri";

/** Pieces shared by the lists of projects and folders in Settings. */

export const thisComputer = () => (isMacOS() ? "this Mac" : "this computer");
export const revealLabel = () => (isMacOS() ? "Open in Finder" : isWindows() ? "Open in Explorer" : "Open folder");

/** Only opened folders can be shown. A saved project that lost that grant gets it back, as opening it would. */
export async function revealProject(path: string): Promise<void> {
  try {
    await api.revealFolder(path);
  } catch (err) {
    if (!String(err).includes("not an opened workspace")) throw err;
    await api.revealFolder(await api.openFolder(path));
  }
}

export function SearchField({
  value,
  onChange,
  label,
  className = "",
}: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  className?: string;
}) {
  const ref = useRef<HTMLLabelElement>(null);
  // Escape clears a search before it closes the dialog.
  useInnerEscape(ref, Boolean(value), () => onChange(""));
  return (
    <label
      ref={ref}
      className={cn(
        "flex h-8 min-w-0 cursor-text items-center gap-2 rounded-[8px] bg-ink/[0.05] pr-1.5 pl-2.5 text-muted hover:bg-ink/[0.08] focus-within:ring-2 focus-within:ring-accent/30",
        controlTransition,
        className,
      )}
    >
      <Symbol name="magnifyingglass" className="size-3.5 shrink-0" />
      <input
        type="text"
        aria-label={label}
        placeholder={label}
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-full min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-muted"
      />
      {value ? (
        <IconButton tone="flat" size="sm" label="Clear search" onClick={() => onChange("")}>
          <Symbol name="xmark" className="size-2.5" />
        </IconButton>
      ) : null}
    </label>
  );
}

/** A project's logo, or an icon, in a soft square. */
export function Tile({ path, icon, tone = "text-muted" }: { path?: string; icon?: string; tone?: string }) {
  return (
    <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-[8px] bg-ink/[0.05]", tone)}>
      {icon ? <Symbol name={icon} className="size-4" /> : <ProjectMark path={path ?? ""} className="size-[18px]" />}
    </span>
  );
}

const tagTones = {
  muted: "bg-ink/[0.06] text-muted",
  accent: "bg-accent/15 text-accent",
  ok: "bg-ok/15 text-ok",
  err: "bg-err/12 text-err",
};

export function Tag({ tone = "muted", title, children }: { tone?: keyof typeof tagTones; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={cn("inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px] leading-none font-medium whitespace-nowrap", tagTones[tone])}
    >
      {children}
    </span>
  );
}

export function EmptyState({ icon, title, text, children }: { icon: string; title: string; text?: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 rounded-[12px] bg-ink/[0.03] px-6 py-8 text-center">
      <Symbol name={icon} className="mb-1.5 size-5 text-muted" />
      <p className="m-0 text-[13px] font-medium text-ink">{title}</p>
      {text ? <p className="m-0 max-w-80 text-[12px] leading-relaxed text-muted">{text}</p> : null}
      {children ? <div className="mt-3 flex gap-2">{children}</div> : null}
    </div>
  );
}

export function RowAction({
  icon,
  label,
  onClick,
  danger = false,
  disabled = false,
  expanded,
  pressed,
  className = "",
}: {
  icon: string;
  label: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  danger?: boolean;
  disabled?: boolean;
  /** Set on a button that opens a menu. */
  expanded?: boolean;
  pressed?: boolean;
  className?: string;
}) {
  return (
    <IconButton
      tone="flat"
      label={label}
      disabled={disabled}
      onClick={onClick}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      aria-pressed={pressed}
      className={cn(danger && "hover:text-err!", className)}
    >
      <Symbol name={icon} className="size-3.5" />
    </IconButton>
  );
}

/** Copies in place, so the confirmation shows on the button itself. */
export function CopyAction({ text, label = "Copy path", className }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <RowAction
      icon={copied ? "checkmark" : "doc.on.doc"}
      label={copied ? "Copied" : label}
      className={cn(copied && "text-ok! opacity-100!", className)}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)}
    />
  );
}

/** Row actions that wait for hover or keyboard focus. */
export const hoverActions =
  "opacity-0 transition-opacity! duration-150 group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 motion-reduce:transition-none";
