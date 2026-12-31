import { createContext, useContext, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Segmented } from "../../components/ui/nav";
import { controlTransition } from "../../components/ui/styles";
import { Switch } from "../../components/ui/switch";

/** A borderless input that matches the flat controls in the wide dialog. */
export const flatFieldClass = cn(
  "h-8 rounded-[8px] bg-ink/[0.05] px-2.5 text-[12px] text-ink outline-none hover:bg-ink/[0.08] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);

export const flatAreaClass = cn(
  "block min-h-16 w-full resize-y rounded-[10px] bg-ink/[0.05] px-3 py-2.5 text-[13px] leading-relaxed text-ink outline-none placeholder:text-muted hover:bg-ink/[0.07] focus:bg-ink/[0.07] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);

/** A label and the line under it. Tight leading keeps the two reading as one item. */
export const labelClass = "text-[13px] leading-[1.3] text-ink";
export const detailClass = "mt-px text-[12px] leading-[1.4] text-muted";

const FlatChrome = createContext(false);

/** Pages inside take the open look of the Settings dialog. Outside, as in Docs, rows stay in a card. */
export function FlatChromeProvider({ children }: { children: ReactNode }) {
  return <FlatChrome value>{children}</FlatChrome>;
}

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
  if (useContext(FlatChrome)) {
    return (
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-7">
        {/* The dialog header above already names the page. */}
        <header className="-mt-3 flex min-h-8 items-center justify-between gap-6">
          <p className="m-0 max-w-[40rem] min-w-0 text-[13px] leading-relaxed text-muted">{text}</p>
          {action ? <div className="shrink-0">{action}</div> : null}
        </header>
        {children}
      </div>
    );
  }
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

/** A labeled set of rows. Each child is one row. */
export function Group({
  title,
  text,
  note,
  action,
  scroll = false,
  children,
}: {
  title: string;
  text?: string;
  /** A short count beside the title. */
  note?: string;
  action?: ReactNode;
  /** Cap the card and scroll the rows. A long list must not grow past the page. */
  scroll?: boolean;
  children: ReactNode;
}) {
  if (useContext(FlatChrome)) {
    return (
      <section className="min-w-0">
        <header className={cn("flex min-h-8 items-center justify-between gap-3", text && "py-1")}>
          {text ? (
            <div className="min-w-0">
              <h3 className={cn("m-0 font-medium", labelClass)}>{title}</h3>
              <p className={cn("mb-0", detailClass)}>{text}</p>
            </div>
          ) : (
            <h3 className="m-0 shrink-0 text-[13px] font-medium text-ink">{title}</h3>
          )}
          {action ? <div className="shrink-0">{action}</div> : null}
          {note && !action ? <div className="min-w-0 truncate text-[12px] text-muted tabular-nums">{note}</div> : null}
        </header>
        {/* Rows keep their inset, so labels line up with the title and hover reaches past it. */}
        <div className={`-mx-3.5 mt-1.5 ${scroll ? "max-h-80 overflow-y-auto" : ""}`}>{children}</div>
      </section>
    );
  }
  return (
    <section className="grid gap-1.5">
      <div className="flex items-end justify-between gap-3 px-0.5">
        <div className="min-w-0">
          <h3 className={cn("m-0 font-medium", labelClass)}>{title}</h3>
          {text ? <p className={cn("mb-0", detailClass)}>{text}</p> : null}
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
  return <div className={`px-3.5 py-2 ${className}`}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 px-3.5 py-2 text-[12px] leading-relaxed text-muted">{children}</p>;
}

/** A setting's name over the line that explains it. Spans, so it can sit inside a button. */
function RowLabel({
  title,
  text,
  strong = false,
  className = "",
}: {
  title: string;
  text?: string;
  strong?: boolean;
  className?: string;
}) {
  return (
    <span className={cn("block flex-1", className)}>
      <span className={cn("block", labelClass, strong && "font-medium")}>{title}</span>
      {text ? <span className={cn("block", detailClass)}>{text}</span> : null}
    </span>
  );
}

/** One labeled setting with its control on the right. */
export function Row({ title, text, children }: { title: string; text?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2.5">
      <RowLabel title={title} text={text} className="min-w-36" />
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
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
    <div className={`flex min-h-7 items-center gap-3 py-1 ${nested ? "pr-3.5 pl-7" : "px-3.5"}`}>
      <span className="w-14 shrink-0 text-[12px] text-muted">{label}</span>
      <span className="flex min-w-0 flex-1 items-center justify-end gap-1">
        <span
          title={title ?? value}
          className={`min-w-0 truncate text-right text-[12px] tabular-nums ${mono ? "font-mono" : ""} ${color}`}
        >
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
      className={cn(
        "flex w-full cursor-pointer items-center gap-4 rounded-[8px] px-3.5 py-2.5 text-left outline-none hover:bg-wash focus-visible:bg-wash",
        controlTransition,
      )}
    >
      <RowLabel title={title} text={text} className="min-w-0" />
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
  if (useContext(FlatChrome)) {
    return (
      <Row title={title} text={text}>
        <Segmented look="flat" label={title} value={value} options={options} onChange={onChange} />
      </Row>
    );
  }
  return (
    <div className="flex items-center gap-4 px-3 py-2">
      <RowLabel title={title} text={text} strong className="min-w-0" />
      <Segmented label={title} value={value} options={options} onChange={onChange} />
    </div>
  );
}
