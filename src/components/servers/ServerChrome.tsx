import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { versionText } from "../../lib/server-add";
import type { KeyStatus, ServerInstallStatus } from "../../lib/tauri";
import { formatBytes } from "../../lib/usage";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { isMacOS } from "../WindowButtons";

export type ProviderId = "xai" | "anthropic" | "minimax" | "openai" | "deepseek";

export const PROVIDERS: { id: ProviderId; label: string; logo: string; mark: string }[] = [
  { id: "xai", label: "Grok", logo: "logo.grok", mark: "bg-[#1a1a1a] text-white" },
  { id: "anthropic", label: "Claude", logo: "logo.claude", mark: "bg-[#d97757] text-[#faf9f5]" },
  { id: "minimax", label: "MiniMax", logo: "logo.minimax", mark: "bg-wash-strong text-ink" },
  { id: "openai", label: "OpenAI", logo: "logo.openai", mark: "bg-[#10a37f] text-white" },
  { id: "deepseek", label: "DeepSeek", logo: "logo.deepseek", mark: "bg-[#4d6bfe] text-white" },
];

export type LocalKeys = Record<ProviderId, KeyStatus | null>;
export type CopyProgress = { phase: string; sent: number; total: number };
export type Tone = "ok" | "warn" | "err" | "accent" | "muted";

export const thisComputer = () => (isMacOS() ? "this Mac" : "this computer");
export const ThisComputer = () => (isMacOS() ? "This Mac" : "This computer");

export function keyHere(keys: LocalKeys, id: ProviderId): boolean {
  return Boolean(keys[id]?.saved || keys[id]?.env);
}

export function versionLabel(status: ServerInstallStatus): string {
  const version = versionText(status.version);
  if (!version || version === "unknown") return "Unknown version";
  return version;
}

/** A real newer build, not the same version shown twice because of a trailing null. */
export function newerVersion(status: ServerInstallStatus): string {
  if (!status.update) return "";
  const next = versionText(status.available || "");
  if (!next || next === versionText(status.version)) return "";
  return next;
}

export const surface = "rounded-[12px] bg-ink/[0.035] ring-1 ring-inset ring-ink/[0.06]";
export const pressable = cn("cursor-pointer disabled:cursor-default", controlTransition, focusRing);

const text: Record<Tone, string> = { ok: "text-ok", warn: "text-warn", err: "text-err", accent: "text-accent", muted: "text-muted" };
const wash: Record<Tone, string> = { ok: "bg-ok/12", warn: "bg-warn/12", err: "bg-err/10", accent: "bg-accent/12", muted: "bg-ink/[0.06]" };

export function toneText(tone: Tone) {
  return text[tone];
}

/** Keyboard focus for a full-width row inside a clipped card. */
export const rowPress = cn("cursor-pointer text-left outline-none hover:bg-ink/[0.04] focus-visible:bg-ink/[0.07] disabled:cursor-default", controlTransition);

export function PageTitle({ title, intro, children }: { title: string; intro?: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 flex-1 basis-64">
        <h2 id="servers-title" className="m-0 text-[20px] leading-tight font-semibold tracking-[-0.02em] text-ink">
          {title}
        </h2>
        {intro ? <p className="mt-1.5 mb-0 text-[13px] leading-relaxed text-muted">{intro}</p> : null}
      </div>
      {children}
    </header>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn(surface, "divide-y divide-ink/[0.06] overflow-hidden", className)}>{children}</div>;
}

export function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
      <div className="flex min-h-7 items-center justify-between gap-3 px-0.5">
        <h3 className="m-0 text-[13px] font-medium text-ink">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Tag({ tone = "muted", title, children }: { tone?: Tone; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={cn("inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] leading-none font-medium whitespace-nowrap", wash[tone], text[tone])}
    >
      {children}
    </span>
  );
}

export function Tile({ icon, tone = "muted", size = "md", children }: { icon: string; tone?: Tone; size?: "md" | "lg"; children?: ReactNode }) {
  return (
    <span
      className={cn(
        "relative flex shrink-0 items-center justify-center",
        size === "lg" ? "size-11 rounded-[12px]" : "size-8 rounded-[8px]",
        wash[tone],
        tone === "muted" ? "text-ink/70" : text[tone],
      )}
    >
      <Symbol name={icon} className={size === "lg" ? "size-5" : "size-4"} />
      {children}
    </span>
  );
}

export function ProviderMark({ provider }: { provider: (typeof PROVIDERS)[number] }) {
  return (
    <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-[8px] ring-1 ring-inset ring-ink/10", provider.mark)}>
      <Symbol name={provider.logo} colored className="size-[18px]" />
    </span>
  );
}

export function reachLabel(online: boolean | null): string {
  return online == null ? "Checking" : online ? "Online" : "Offline";
}

export function Status({ online }: { online: boolean | null }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-[12px]", online == null ? "text-muted" : online ? "text-ok" : "text-err")}>
      <span className={cn("size-1.5 rounded-full", online == null ? "animate-pulse bg-muted" : online ? "bg-ok" : "bg-err")} />
      {reachLabel(online)}
    </span>
  );
}

const noticeIcon: Record<Tone, string> = {
  ok: "checkmark.circle.fill",
  warn: "exclamationmark.triangle.fill",
  err: "exclamationmark.triangle.fill",
  accent: "info.circle",
  muted: "info.circle",
};

export function Notice({
  tone,
  icon,
  title,
  children,
  action,
  role,
}: {
  tone: Tone;
  icon?: string;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  role?: string;
}) {
  return (
    <div role={role} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-[12px] px-3.5 py-3", tone === "muted" ? "bg-ink/[0.04]" : wash[tone])}>
      <div className="flex min-w-56 flex-1 items-start gap-2.5">
        <Symbol name={icon ?? noticeIcon[tone]} className={cn("mt-0.5 size-4 shrink-0", text[tone])} />
        <div className="min-w-0 flex-1">
          {title ? <div className="text-[13px] leading-5 font-medium text-ink">{title}</div> : null}
          {children ? <div className={cn("break-words", title ? "text-[12px] leading-relaxed text-ink/65" : "text-[13px] leading-5 text-ink/85")}>{children}</div> : null}
        </div>
      </div>
      {action ? <div className="ml-auto flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

export function Line({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-9 items-center gap-4 px-3.5 py-1.5">
      <span className="w-28 shrink-0 text-[12px] text-muted">{label}</span>
      <span className={cn("flex min-w-0 flex-1 items-center justify-end gap-2 text-right text-[12px] text-ink tabular-nums", mono && "font-mono")}>
        {children}
      </span>
    </div>
  );
}

export function Item({ icon, title, detail, children }: { icon?: ReactNode; title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center gap-3 px-3.5 py-2.5">
      {icon}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] leading-[1.35] text-ink">{title}</div>
        {detail ? <div className="text-[12px] leading-[1.45] text-muted">{detail}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function CopyBar({ progress, waiting = "Preparing" }: { progress: CopyProgress | null; waiting?: string }) {
  const total = progress?.total ?? 0;
  const sent = progress?.sent ?? 0;
  const ratio = total > 0 ? Math.min(1, sent / total) : progress?.phase === "installing" ? 1 : 0;
  const label =
    progress?.phase === "installing"
      ? "Starting TwanAgent"
      : progress?.phase === "reading"
        ? "Reading the program"
        : progress?.phase === "downloading"
          ? `Downloading ${formatBytes(sent)} of ${formatBytes(total)}`
          : total > 0
          ? `Copying ${formatBytes(sent)} of ${formatBytes(total)}`
          : waiting;
  const percent = Math.round(ratio * 100);
  return (
    <div className="grid gap-2">
      <div className="flex items-center justify-between text-[12px] text-muted">
        <span>{label}</span>
        <span className="tabular-nums">{total > 0 ? `${percent}%` : ""}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-ink/10" role="progressbar" aria-label={label} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className={cn("h-full rounded-full bg-accent transition-[width] duration-150", !total && !ratio && "w-1/3 animate-pulse")} style={total || ratio ? { width: `${percent}%` } : undefined} />
      </div>
    </div>
  );
}
