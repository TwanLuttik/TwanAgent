import type { ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/cn";
import type { ProviderId } from "../../lib/provider";
import type { OverviewAccount, UsageView } from "../../lib/provider-overview";
import { accountIcon } from "./ProviderOverview";
import { UsageBars, UsageCredit } from "./ProviderUsage";
import { detailClass, labelClass } from "./SettingsChrome";
import { Tag, Tile } from "./SettingsList";

export type RowUsage = { provider: ProviderId; view: UsageView | null };

/** What each login in the manage dialog has left, by account id. */
export type AccountUsageLookup = (id: string) => RowUsage;

/** One login in the manage dialog. */
export function AccountRow({
  kind,
  title,
  detail,
  active = false,
  usage,
  actions,
  children,
}: {
  kind: OverviewAccount["kind"];
  title: string;
  detail: ReactNode;
  active?: boolean;
  usage?: RowUsage;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const view = usage?.view ?? null;
  return (
    <div className="@container grid gap-3.5 px-3.5 py-3">
      <div className="flex items-center gap-3">
        <Tile icon={accountIcon[kind]} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn("truncate", labelClass)}>{title}</span>
            {active ? <Tag tone="ok">In use</Tag> : null}
          </div>
          <div className={cn("truncate", detailClass)}>{detail}</div>
        </div>
        {view?.kind === "credit" ? <UsageCredit view={view} /> : null}
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {usage && view?.kind === "bars" ? (
        <div className="@md:pl-11">
          <UsageBars provider={usage.provider} bars={view.bars} />
        </div>
      ) : null}
      {children ? <div className="@md:pl-11">{children}</div> : null}
    </div>
  );
}

export function UseAccountButton({ busy, onUse }: { busy: boolean; onUse: () => void }) {
  return (
    <Button size="sm" disabled={busy} onClick={onUse}>
      {busy ? "Saving…" : "Use"}
    </Button>
  );
}
