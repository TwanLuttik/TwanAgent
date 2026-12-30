import { useState, type ReactNode } from "react";
import { Symbol } from "../../components/Symbol";
import { Segmented } from "../../components/ui";
import { formatTokenCount } from "../../lib/context";
import { usageShareLabel } from "../../lib/usage";
import {
  USAGE_PROVIDER_COLORS,
  sortUsage,
  type UsageGroup,
  type UsageMetric,
  type UsageReport,
} from "../../lib/usage-report";
import type { UsageFocus } from "./UsageChart";
import { ProviderMark, UsageSection, costLabel } from "./UsageChrome";

type Grouping = "models" | "projects" | "chats";

const LIMIT = 8;
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_7rem_3rem_4.5rem] items-center gap-x-3";

export function UsageBreakdown({
  report,
  metric,
  filtered,
  onFocus,
  onProject,
}: {
  report: UsageReport;
  metric: UsageMetric;
  filtered: boolean;
  onFocus: (focus: UsageFocus | null) => void;
  onProject: (key: string) => void;
}) {
  const [chosen, setChosen] = useState<Grouping>("models");
  const [all, setAll] = useState(false);
  const grouping = filtered && chosen === "projects" ? "chats" : chosen;
  const options: { id: Grouping; label: string }[] = [
    { id: "models", label: "Models" },
    ...(filtered ? [] : [{ id: "projects" as const, label: "Projects" }]),
    { id: "chats", label: "Chats" },
  ];
  const list = grouping === "models" ? [] : sortUsage(report[grouping], metric);
  const shown = all ? list : list.slice(0, LIMIT);

  const cells = (group: UsageGroup, color: string, name: ReactNode, sub?: ReactNode, strong = true) => (
    <>
      <span className="min-w-0">
        <span className={`block truncate text-[13px] leading-5 ${strong ? "font-medium text-ink" : "text-ink/80"}`} title={group.name}>
          {name}
        </span>
        {sub ? <span className="block truncate text-[11px] leading-4 text-muted">{sub}</span> : null}
      </span>
      <span className="flex items-center gap-2">
        <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-wash">
          <span
            className="block h-full rounded-full"
            style={{
              width: `${report[metric] > 0 ? (group[metric] / report[metric]) * 100 : 0}%`,
              minWidth: group[metric] > 0 ? 2 : 0,
              background: color,
              opacity: strong ? 1 : 0.55,
            }}
          />
        </span>
        <span className="w-9 shrink-0 text-right text-[11px] tabular-nums text-muted">
          {usageShareLabel(group[metric], report[metric])}
        </span>
      </span>
      <Cell strong={metric === "tokens"}>{formatTokenCount(group.tokens)}</Cell>
      <Cell strong={metric === "usd"} muted={!group.priced} title={group.priced ? undefined : "No list price"}>
        {costLabel(group)}
      </Cell>
    </>
  );

  return (
    <UsageSection
      title="Breakdown"
      className="flex flex-col"
      flush
      action={
        <Segmented
          look="flat"
          label="Group usage by"
          value={grouping}
          options={options}
          onChange={(next) => {
            setChosen(next);
            setAll(false);
            onFocus(null);
          }}
        />
      }
    >
      <div className="-mx-2">
          <div className={`${COLUMNS} px-2 pb-1 text-[11px] text-muted`}>
            <span />
            <span className="text-right">Share</span>
            <span className="text-right">Tokens</span>
            <span className="text-right">Spend</span>
          </div>
          {grouping === "models"
            ? sortUsage(report.providers, metric).map((provider) => {
                const models = sortUsage(provider.models, metric);
                const color = USAGE_PROVIDER_COLORS[provider.provider];
                const single = models.length === 1;
                const hover = (focus: UsageFocus) => ({
                  onMouseEnter: () => onFocus(focus),
                  onMouseLeave: () => onFocus(null),
                });
                return (
                  <div key={provider.key}>
                    <div
                      className={`${COLUMNS} rounded-[8px] px-2 py-2 hover:bg-wash`}
                      {...hover({ provider: provider.provider })}
                    >
                      {cells(
                        provider,
                        color,
                        <span className="flex items-center gap-2">
                          <ProviderMark id={provider.provider} />
                          <span className="truncate">{provider.name}</span>
                        </span>,
                        <span className="block truncate pl-6">
                          {join(single ? models[0]!.name : "", single ? serverNote(provider.server) : "") ||
                            `${models.length} models`}
                        </span>,
                      )}
                    </div>
                    {single
                      ? null
                      : models.map((model) => (
                          <div
                            key={model.key}
                            className={`${COLUMNS} rounded-[8px] px-2 py-1 hover:bg-wash`}
                            {...hover({ provider: model.provider, model: model.key })}
                          >
                            {cells(
                              model,
                              color,
                              <span className="block truncate pl-6 text-[12px]">
                                {model.name}
                                {model.server > 0 ? <span className="ml-2 text-[11px] text-muted">{serverNote(model.server)}</span> : null}
                              </span>,
                              undefined,
                              false,
                            )}
                          </div>
                        ))}
                  </div>
                );
              })
            : shown.map((group) =>
                grouping === "projects" ? (
                  <button
                    key={group.key}
                    type="button"
                    title={`Show only ${group.name}`}
                    onClick={() => onProject(group.key)}
                    className={`${COLUMNS} w-full cursor-pointer rounded-[8px] px-2 py-2 text-left outline-none hover:bg-wash focus-visible:bg-wash`}
                  >
                    {cells(
                      group,
                      "var(--color-accent)",
                      <span className="flex items-center gap-2">
                        <Symbol name="folder" className="size-4 shrink-0 text-muted" />
                        <span className="truncate font-normal">{group.name}</span>
                      </span>,
                    )}
                  </button>
                ) : (
                  <div key={group.key} className={`${COLUMNS} px-2 py-1.5`}>
                    {cells(
                      group,
                      "var(--color-accent)",
                      <span className="font-normal">{group.name}</span>,
                      join(filtered ? "" : group.detail, serverNote(group.server)),
                    )}
                  </div>
                ),
              )}
          {list.length > LIMIT ? (
            <button
              type="button"
              onClick={() => setAll((open) => !open)}
              className="mt-1 w-full cursor-pointer rounded-[8px] py-1.5 text-[12px] text-muted hover:bg-wash hover:text-ink"
            >
              {all ? "Show fewer" : `Show all ${list.length}`}
            </button>
          ) : null}
      </div>
    </UsageSection>
  );
}

function Cell({ strong, muted, title, children }: { strong: boolean; muted?: boolean; title?: string; children: ReactNode }) {
  return (
    <span title={title} className={`text-right text-[12px] tabular-nums ${muted ? "text-muted/60" : strong ? "font-medium text-ink" : "text-muted"}`}>
      {children}
    </span>
  );
}

const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
const serverNote = (tokens: number) => (tokens > 0 ? `${formatTokenCount(tokens)} on a server` : "");
