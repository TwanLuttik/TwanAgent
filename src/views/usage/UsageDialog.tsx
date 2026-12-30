import { useMemo, useState } from "react";
import { AccountForecastView, forecastTitle } from "../../components/AccountForecast";
import { Button, OptionSelect, ScreenDialog, ScreenDialogBody, Segmented, useDialogPresence, type ScreenDialogMotion } from "../../components/ui";
import { useAccountForecasts, useUsageLog } from "../../hooks/useUsage";
import { folderName, projectKey } from "../../lib/core";
import { usageMix, type UsageRange } from "../../lib/usage";
import { buildUsageReport, type UsageMetric } from "../../lib/usage-report";
import { useMain } from "../main/context";
import { UsageOverview, type CloudContext } from "./UsageOverview";

type Tab = "overview" | "limits";
type RangeId = "24h" | "7" | "30" | "90";

const RANGES: { id: RangeId; label: string }[] = [
  { id: "24h", label: "24h" },
  { id: "7", label: "7d" },
  { id: "30", label: "30d" },
  { id: "90", label: "90d" },
];

export function UsageDialog() {
  const { closeUsage, folderOpen, showUsage } = useMain();
  const { mounted, motion } = useDialogPresence(showUsage);
  if (!mounted) return null;
  return <OpenUsageDialog onClose={folderOpen ? undefined : closeUsage} motion={motion} />;
}

function OpenUsageDialog({ onClose, motion }: { onClose?: () => void; motion: ScreenDialogMotion }) {
  const log = useUsageLog();
  const forecasts = useAccountForecasts(log.events);
  const [tab, setTab] = useState<Tab>("overview");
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
  const warnings = forecasts.headline.count;

  return (
    <ScreenDialog
      title="Usage"
      motion={motion}
      onClose={onClose}
      tabs={
        <Segmented<Tab>
          look="tabs"
          label="Usage sections"
          value={tab}
          onChange={setTab}
          options={[
            { id: "overview", label: "Overview" },
            {
              id: "limits",
              label: "Limits",
              badge:
                warnings > 0 ? (
                  <span className="font-semibold text-warn tabular-nums" title={forecastTitle(forecasts.headline)}>
                    {warnings}
                  </span>
                ) : null,
            },
          ]}
        />
      }
      actions={
        tab === "overview" ? (
          <>
            <OptionSelect flat label="Project" value={project} onValueChange={setProject} options={projects} />
            <Segmented look="flat" label="Usage range" value={rangeId} options={RANGES} onChange={setRangeId} />
          </>
        ) : null
      }
    >
      <ScreenDialogBody key={tab}>
        {tab === "limits" ? (
          <AccountForecastView {...forecasts} />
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
                <div className="grid grid-cols-[minmax(0,1fr)_260px] gap-12">
                  <div className="h-56 rounded-[10px] bg-ink/[0.04]" />
                  <div className="h-56 rounded-[10px] bg-ink/[0.04]" />
                </div>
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
                onLimits={() => setTab("limits")}
              />
            )}
          </div>
        )}
      </ScreenDialogBody>
    </ScreenDialog>
  );
}
