import type { ReactNode } from "react";
import { Symbol } from "../../components/Symbol";
import { formatTokenCount } from "../../lib/context";
import { formatUsd } from "../../lib/usage";
import { USAGE_PROVIDER_COLORS, usageProviderLogo, type UsageGroup, type UsageMetric, type UsageProvider } from "../../lib/usage-report";

export const providerColor = (id: UsageProvider) => USAGE_PROVIDER_COLORS[id];

export function amountLabel(metric: UsageMetric, value: number): string {
  return metric === "usd" ? formatUsd(value) : formatTokenCount(value);
}

export function costLabel(group: Pick<UsageGroup, "usd" | "priced">): string {
  return group.priced ? formatUsd(group.usd) : "—";
}

export function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : `${word}s`}`;
}

/** The provider's own mark in its color. Unknown models get a dot. */
export function ProviderMark({ id }: { id: UsageProvider }) {
  const logo = usageProviderLogo(id);
  return (
    <span className="flex size-4 shrink-0 items-center justify-center" style={{ color: providerColor(id) }}>
      {logo ? <Symbol name={logo} colored className="size-3.5" /> : <span className="usage-dot bg-muted/50" />}
    </span>
  );
}

export function Dot({ color }: { color: string }) {
  return <span className="size-2 shrink-0 rounded-full" style={{ background: color }} aria-hidden />;
}

/** A titled block. Spacing separates sections, so there is no frame. */
export function UsageSection({
  title,
  action,
  children,
  className = "",
  flush = false,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  /** The action is a full control rather than a short note. */
  flush?: boolean;
}) {
  return (
    <section className={`min-w-0 ${className}`}>
      <header className="mb-3 flex h-8 items-center justify-between gap-3">
        <h3 className="m-0 shrink-0 text-[13px] font-medium text-ink">{title}</h3>
        {flush ? action : <div className="-my-1 min-w-0 truncate py-1 text-[12px] text-muted">{action}</div>}
      </header>
      {children}
    </section>
  );
}
