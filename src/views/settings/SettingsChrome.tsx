import type { ReactNode } from "react";
import { Segmented } from "../../components/ui/nav";
import { Switch } from "../../components/ui/switch";

export { fieldClass } from "../../components/ui/field";

export function Page({
  title,
  text,
  action,
  children,
}: {
  title: string;
  text?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-5">
      <header className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="m-0 text-[22px] font-semibold tracking-[-0.02em] text-ink">{title}</h2>
          {text ? <p className="mt-1 mb-0 max-w-[36rem] text-[13px] leading-relaxed text-muted">{text}</p> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </header>
      {children}
    </div>
  );
}

/** A labeled panel. Children are stacked with hairlines, so each child is one row. */
export function Group({
  title,
  text,
  action,
  scroll = false,
  children,
}: {
  title: string;
  text?: string;
  action?: ReactNode;
  /** Cap the card and scroll the rows. A long list must not grow past the page. */
  scroll?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-1.5">
      <div className="flex items-end justify-between gap-3 px-0.5">
        <div className="min-w-0">
          <h3 className="m-0 text-[13px] font-medium text-ink">{title}</h3>
          {text ? <p className="mt-0.5 mb-0 text-[12px] leading-relaxed text-muted">{text}</p> : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className={`settings-card divide-y rounded-[10px] border ${scroll ? "max-h-80 overflow-y-auto" : "overflow-hidden"}`}>
        {children}
      </div>
    </section>
  );
}

export function Block({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`px-3 py-2.5 ${className}`}>{children}</div>;
}

export function Line({
  label,
  value,
  mono,
  ok,
  tone,
  title,
  action,
  nested = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  ok?: boolean;
  tone?: "ok" | "err" | "muted";
  title?: string;
  action?: ReactNode;
  /** Indents a row that belongs to the account above it. */
  nested?: boolean;
}) {
  const color = tone === "ok" || ok ? "text-ok" : tone === "err" ? "text-err" : tone === "muted" ? "text-muted" : "text-ink";
  return (
    <div className={`flex min-h-8 items-center gap-3 py-1.5 ${nested ? "pr-3 pl-8" : "px-3"}`}>
      <span className="w-14 shrink-0 text-[12px] text-muted">{label}</span>
      <span className="flex min-w-0 flex-1 items-center justify-end gap-1">
        <span title={title ?? value} className={`min-w-0 truncate text-right text-[13px] ${mono ? "font-mono" : ""} ${color}`}>
          {value}
        </span>
        {action}
      </span>
    </div>
  );
}

export function Toggle({
  title,
  text,
  checked,
  onChange,
}: {
  title: string;
  text?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-wash"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">{title}</span>
        {text ? <span className="mt-0.5 block text-[12px] leading-snug text-muted">{text}</span> : null}
      </span>
      <Switch on={checked} />
    </button>
  );
}

export function Choice<T extends string>({
  title,
  text,
  value,
  options,
  onChange,
}: {
  title: string;
  text?: string;
  value: T;
  options: readonly { id: T; label: string }[];
  onChange: (id: T) => void;
}) {
  return (
    <div className="flex items-center gap-4 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{title}</div>
        {text ? <div className="mt-0.5 text-[12px] leading-snug text-muted">{text}</div> : null}
      </div>
      <Segmented label={title} value={value} options={options} onChange={onChange} />
    </div>
  );
}
