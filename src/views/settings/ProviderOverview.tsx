import type { ReactNode } from "react";
import { Symbol } from "../../components/Symbol";
import { Button } from "../../components/ui/button";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { cn } from "../../lib/cn";
import type { ProviderId } from "../../lib/provider";
import { cliUpdate, usageView, type DetectedCli, type OverviewAccount, type ProviderOverview } from "../../lib/provider-overview";
import { USAGE_PROVIDER_COLORS } from "../../lib/usage-report";
import { UsageBars, UsageCredit, UsageLoading } from "./ProviderUsage";
import { detailClass, labelClass } from "./SettingsChrome";
import { Tag } from "./SettingsList";

export const accountIcon: Record<OverviewAccount["kind"], string> = {
  cli: "terminal",
  key: "key",
  env: "chevron.left.forwardslash.chevron.right",
  named: "person",
};

/** A provider's logo in a soft square. */
export function ProviderTile({ id, logo, large = false, dim = false }: { id: ProviderId; logo: string; large?: boolean; dim?: boolean }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center bg-ink/[0.05]",
        large ? "size-10 rounded-[11px]" : "size-9 rounded-[10px]",
      )}
      style={{ color: USAGE_PROVIDER_COLORS[id] }}
    >
      <Symbol name={logo} colored className={cn(large ? "size-5" : "size-[18px]", dim && "opacity-60")} />
    </span>
  );
}

export function CliUpdateButton({ version, updating, disabled, onClick }: { version: string; updating: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={`Update the CLI to ${version}`}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent/15 px-2 text-[11px] font-medium whitespace-nowrap text-accent hover:bg-accent/25 disabled:cursor-default disabled:opacity-60",
        controlTransition,
        focusRing,
      )}
    >
      <Symbol name="arrow.up" className={cn("size-2.5", updating && "animate-pulse")} />
      {updating ? "Updating…" : `Update to ${version}`}
    </button>
  );
}

function accountLine(account: OverviewAccount): string {
  return account.detail ? `${account.label} · ${account.detail}` : account.label;
}

/** One provider on the Providers page: its logins and every limit they report. */
export function ProviderOverviewCard({
  id,
  title,
  logo,
  cli,
  overview,
  hint,
  loadingUsage,
  nowMs,
  updating,
  updateLocked,
  onUpdate,
  onOpen,
}: {
  id: ProviderId;
  title: string;
  logo: string;
  cli: DetectedCli | null;
  overview: ProviderOverview;
  hint: string;
  loadingUsage: boolean;
  nowMs: number;
  updating: boolean;
  updateLocked: boolean;
  onUpdate: () => void;
  onOpen: () => void;
}) {
  const { state, accounts } = overview;
  const connected = state === "connected";
  const rows = accounts.map((account) => ({ account, view: usageView(id, account.usage, nowMs) }));
  const only = connected && rows.length === 1 ? rows[0] : null;
  // Only a CLI plan is sure enough to have limits that a placeholder is worth the space.
  const waitingFor = loadingUsage && connected && id !== "openai" ? rows.find((row) => row.account.kind === "cli" && !row.view)?.account.id : undefined;
  const update = cliUpdate(cli);
  const subtitle =
    state === "checking"
      ? "Checking…"
      : state === "offline"
        ? hint
        : only
          ? accountLine(only.account)
          : `${rows.length} accounts`;

  // Above the click area, so the reset time shows on hover.
  const lifted = (body: ReactNode) =>
    body ? (
      <div className="relative cursor-pointer" onClick={onOpen}>
        {body}
      </div>
    ) : null;
  const meters = (row: (typeof rows)[number]) =>
    lifted(
      row.view?.kind === "bars" ? <UsageBars provider={id} bars={row.view.bars} /> : row.account.id === waitingFor ? <UsageLoading /> : null,
    );
  const onlyMeters = only ? meters(only) : null;
  return (
    <li
      className={cn(
        "@container relative rounded-[12px]",
        controlTransition,
        connected ? "bg-ink/[0.035] hover:bg-ink/[0.055]" : "hover:bg-ink/[0.04]",
      )}
    >
      <div className={cn("flex items-center gap-3 px-3.5", connected ? "py-2.5" : "py-2")}>
        <button
          type="button"
          onClick={onOpen}
          aria-label={`${state === "offline" ? "Connect" : "Manage"} ${title}`}
          tabIndex={state === "offline" ? -1 : undefined}
          aria-hidden={state === "offline" || undefined}
          // The click area covers the card. The update button sits above it.
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left outline-none after:absolute after:inset-0 after:rounded-[12px] focus-visible:after:ring-2 focus-visible:after:ring-accent/30 focus-visible:after:ring-inset"
        >
          <ProviderTile id={id} logo={logo} dim={!connected} />
          <span className="block min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className={cn("truncate font-medium", labelClass)}>{title}</span>
              {cli?.installed && !update ? (
                <span className="truncate text-[11px] text-muted tabular-nums" title={cli.path || undefined}>
                  CLI{cli.version ? ` ${cli.version}` : ""}
                </span>
              ) : null}
            </span>
            <span className={cn("block", state === "offline" ? "text-pretty" : "truncate", detailClass)}>{subtitle}</span>
          </span>
        </button>
        {only?.view?.kind === "credit" ? <UsageCredit view={only.view} /> : null}
        {update ? (
          <span className="relative flex">
            <CliUpdateButton version={update} updating={updating} disabled={updateLocked} onClick={onUpdate} />
          </span>
        ) : null}
        {state === "offline" ? (
          <Button size="sm" className="relative shrink-0" aria-label={`Connect ${title}`} onClick={onOpen}>
            Connect
          </Button>
        ) : (
          <span aria-hidden className="flex shrink-0 items-center gap-1 text-[12px] text-muted">
            <span className="hidden @lg:inline">Manage</span>
            <Symbol name="chevron.right" className="size-3" />
          </span>
        )}
      </div>

      {onlyMeters ? <div className="pt-0.5 pr-3.5 pb-3 pl-3.5 @md:pl-[62px]">{onlyMeters}</div> : null}

      {connected && !only ? (
        <ul className="m-0 grid list-none gap-0 p-0 pr-3.5 pb-1.5 pl-3.5 @md:pl-[62px]">
          {rows.map((row) => {
            const body = meters(row);
            return (
              <li key={row.account.id} className="grid gap-2.5 border-t border-ink/[0.06] py-2">
                <div className="flex min-h-6 items-center gap-2">
                  <Symbol name={accountIcon[row.account.kind]} className="size-3.5 shrink-0 text-muted" />
                  <span className="truncate text-[12px] text-ink">{row.account.label}</span>
                  {row.account.detail ? <span className="hidden truncate text-[12px] text-muted @md:inline">{row.account.detail}</span> : null}
                  {row.account.active ? <Tag tone="ok">In use</Tag> : null}
                  <span className="ml-auto flex">{row.view?.kind === "credit" ? <UsageCredit view={row.view} /> : null}</span>
                </div>
                {body ? <div className="pb-1">{body}</div> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}
