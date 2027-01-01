import { useMemo, useState } from "react";
import { AccountForecastView } from "../../components/AccountForecast";
import { CaptainAnalyticsPage } from "../../components/captain-analytics/CaptainAnalyticsPage";
import { Button, InHeader, OptionSelect, ScreenDialogBody, Segmented } from "../../components/ui";
import { useUsageLog, type AccountForecasts } from "../../hooks/useUsage";
import { folderName, projectKey } from "../../lib/core";
import type { UsageTab } from "../../lib/settings-nav";
import { usageMix, type UsageRange } from "../../lib/usage";
import { buildUsageReport, type UsageMetric } from "../../lib/usage-report";
import { UsageOverview, type CloudContext } from "./UsageOverview";

type RangeId = "24h" | "7" | "30" | "90";

const RANGES: { id: RangeId; label: string }[] = [
  { id: "24h", label: "24h" },
  { id: "7", label: "7d" },
  { id: "30", label: "30d" },
  { id: "90", label: "90d" },
];

/** The usage overview, captain analytics, and the plan limits, as pages of Settings. Filters outlive a switch between them. */
export function UsagePane({
  tab,
  forecasts,
  onLimits,
}: {
  tab: UsageTab;
  forecasts: AccountForecasts;
  onLimits: () => void;
}) {
  const log = useUsageLog();
  const [rangeId, setRangeId] = useState<RangeId>("30");
  const [project, setProject] = useState("");
  const [chosen, setChosen] = useState<UsageMetric>("usd");
  const range: UsageRange = rangeId === "24h" ? "24h" : (Number(rangeId) as 7 | 30 | 90);

  const report = useMemo(
    () => buildUsageReport(log.events, { range, workspacePath: project || null }),
    [log.events, range, project],
  );
  const mix = useMemo(() => usageMix(log.events, { range, workspacePath: project || null }), [log.events, range, project]);
  // Every project seen in the loaded history, so a filter keeps its name in a quieter range.
  const projects = useMemo(() => {
    const names = new Map<string, string>();
    for (const ev of log.events) {
      const key = projectKey(ev.workspace_path);
      if (key && !names.has(key)) names.set(key, ev.workspace_name || folderName(ev.workspace_path));
    }
    return [
      { value: "", label: "All projects" },
      ...[...names].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [log.events]);
  const cloud = useMemo((): CloudContext | null => {
    const shown = log.cloud.filter((row) => row.chats.length > 0 && (!project || projectKey(row.project_path) === project));
    const chats = shown.flatMap((row) => row.chats);
    if (chats.length === 0) return null;
    return { tokens: chats.reduce((sum, chat) => sum + chat.prompt_tokens, 0), chats: chats.length, projects: shown.length };
  }, [log.cloud, project]);

  // A chart of spend says nothing when no model has a price.
  const metric: UsageMetric = chosen === "usd" && report.usd <= 0 && report.tokens > 0 ? "tokens" : chosen;
  return (
    <>
      {tab !== "limits" ? (
        <InHeader at="actions">
          {tab === "usage" ? <OptionSelect flat label="Project" value={project} onValueChange={setProject} options={projects} /> : null}
          <Segmented look="flat" label="Usage range" value={rangeId} options={RANGES} onChange={setRangeId} />
        </InHeader>
      ) : null}
      <ScreenDialogBody key={tab}>
        {tab === "limits" ? (
          <AccountForecastView {...forecasts} />
        ) : tab === "captains" ? (
          <CaptainAnalyticsPage range={range} />
        ) : (
          <div className="grid gap-4">
            {log.error ? (
              <div className="flex items-center gap-3 rounded-[10px] bg-err/10 px-3 py-2 text-[12px] text-err" role="alert">
                <span className="min-w-0 flex-1">Couldn't load usage. {log.error}</span>
                <Button size="sm" onClick={log.retry}>
                  Try again
                </Button>
              </div>
            ) : null}
            {log.phase === "loading" ? (
              <div className="grid gap-8 motion-safe:animate-pulse" role="status" aria-label="Loading usage">
                <div className="h-[300px] rounded-[10px] bg-ink/[0.04]" />
                <div className="h-56 rounded-[10px] bg-ink/[0.04]" />
              </div>
            ) : log.error && log.events.length === 0 ? null : (
              <UsageOverview
                report={report}
                mix={mix}
                metric={metric}
                onMetric={setChosen}
                cloud={cloud}
                forecasts={forecasts}
                filtered={project !== ""}
                onProject={setProject}
                onLimits={onLimits}
              />
            )}
          </div>
        )}
      </ScreenDialogBody>
    </>
  );
}
