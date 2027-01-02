import { useMemo, useState, type ReactNode } from "react";
import { useCaptainAnalytics } from "../../hooks/useCaptainAnalytics";
import { chartSeries, count, endedRuns, isEmptyReport, percent, rangeWords, rowTokens, runLength, trackingCover, type CaptainAnalytics } from "../../lib/captain-analytics";
import { formatTokenCount } from "../../lib/context";
import { folderName } from "../../lib/core";
import { usageShareLabel, type UsageRange } from "../../lib/usage";
import { UsageSection } from "../../views/usage/UsageChrome";
import { Stat } from "../../views/usage/UsageOverview";
import { CaptainAvatar } from "../CaptainAvatar";
import { Symbol } from "../Symbol";
import { Button, IconButton, Segmented } from "../ui";
import { join, Note } from "./AnalyticsBits";
import { CheckSection, OutcomeSection, RoutineSection, TeamSection } from "./CaptainSections";
import { CaptainTable } from "./CaptainTable";
import { CaptainTokenChart } from "./CaptainTokenChart";
import { CostSection } from "./CostSection";

type Mode = "split" | "captains";
const MODES: { id: Mode; label: string }[] = [
  { id: "split", label: "Captain vs team" },
  { id: "captains", label: "By captain" },
];
const FAMILIES = [
  { id: "together", label: "With children" },
  { id: "apart", label: "Children apart" },
] as const;

/** The Captains page of Usage in Settings. */
export function CaptainAnalyticsPage({ range }: { range: UsageRange }) {
  // The path drilled through, so Back returns to a parent captain.
  const [path, setPath] = useState<string[]>([]);
  const [split, setSplit] = useState(false);
  const captain = path[path.length - 1] ?? "";
  const { state, reload } = useCaptainAnalytics(range, captain, split);
  const back = () => setPath((prev) => prev.slice(0, -1));

  const error = state.phase === "loading" ? "" : state.error;
  return (
    <div className="@container grid gap-4">
      {error ? (
        <div className="flex items-center gap-3 rounded-[10px] bg-err/10 px-3 py-2 text-[12px] text-err" role="alert">
          <span className="min-w-0 flex-1">Couldn't load captain analytics. {error}</span>
          {captain ? (
            <Button size="sm" onClick={back}>
              Back
            </Button>
          ) : null}
          <Button size="sm" onClick={reload}>
            Try again
          </Button>
        </div>
      ) : null}
      {state.phase === "loading" ? (
        <div className="grid gap-8 motion-safe:animate-pulse" role="status" aria-label="Loading captain analytics">
          <div className="h-[300px] rounded-[10px] bg-ink/[0.04]" />
          <div className="h-56 rounded-[10px] bg-ink/[0.04]" />
        </div>
      ) : state.phase === "ready" ? (
        <div className={`transition-opacity ${state.stale ? "opacity-60" : ""}`} aria-busy={state.stale}>
          <CaptainAnalyticsBody
            report={state.report}
            range={state.range}
            split={split}
            onSplit={setSplit}
            onOpen={(id) => setPath((prev) => (prev[prev.length - 1] === id ? prev : [...prev, id]))}
            onBack={back}
            onReload={reload}
            busy={state.stale}
          />
        </div>
      ) : null}
    </div>
  );
}

export function CaptainAnalyticsBody({
  report,
  range,
  split,
  onSplit,
  onOpen,
  onBack,
  onReload,
  busy = false,
}: {
  report: CaptainAnalytics;
  range: UsageRange;
  split: boolean;
  onSplit: (split: boolean) => void;
  onOpen: (id: string) => void;
  onBack: () => void;
  onReload: () => void;
  busy?: boolean;
}) {
  const [chosen, setChosen] = useState<Mode>("split");
  const [hover, setHover] = useState<string | null>(null);
  const many = report.captains.filter((row) => rowTokens(row) > 0).length > 1;
  const mode: Mode = many ? chosen : "split";
  const series = useMemo(() => chartSeries(report, mode), [report, mode]);
  const starts = useMemo(() => report.buckets.map((b) => b.at), [report]);
  const { focus } = report;
  const total = rowTokens(report);
  const ended = endedRuns(report.runs);
  const cover = trackingCover(report);

  const families = report.has_children ? (
    <Segmented look="flat" label="Child captains" value={split ? "apart" : "together"} options={FAMILIES} onChange={(id) => onSplit(id === "apart")} />
  ) : null;
  const reload = (
    <IconButton label="Refresh" tone="flat" onClick={onReload} disabled={busy}>
      <Symbol name="arrow.clockwise" className="size-3.5" />
    </IconButton>
  );

  const header = focus ? (
    <div className="flex flex-wrap items-center gap-3">
      <IconButton label="Back" tone="flat" onClick={onBack}>
        <Symbol name="chevron.left" className="size-4" />
      </IconButton>
      <CaptainAvatar still seed={focus.seed} color={focus.color || "blue"} className="size-8 shrink-0 [image-rendering:pixelated]" />
      <div className="min-w-0 flex-1">
        <h2 className="m-0 truncate text-[15px] font-semibold">{focus.name || "Captain"}</h2>
        <p className="m-0 truncate text-[12px] text-muted">
          {join(folderName(focus.home), focus.parent && `Child of ${focus.parent}`, focus.children > 0 && `Includes ${count(focus.children, "child captain")}`)}
        </p>
      </div>
      {families}
      {reload}
    </div>
  ) : null;

  const footer = (
    <div className="grid gap-1 border-t border-line/60 pt-4">
      {cover.partial ? (
        <Note>Activity from before tracking started {cover.since} is reconstructed from captain chats. Older routine runs can't show stops or pauses.</Note>
      ) : null}
      <Note>
        {join(
          "Tokens are counted like the Overview, for local usage only",
          "Deleted captains are left out",
          report.remote > 0 && `${count(report.remote, "captain")} on servers ${report.remote === 1 ? "isn't" : "aren't"} included`,
        )}
        .
      </Note>
    </div>
  );

  if (isEmptyReport(report)) {
    return (
      <div className="grid gap-6 px-1.5">
        {header}
        <Empty
          title={report.known === 0 ? "No captains yet" : `No captain activity in the last ${rangeWords(range)}`}
          text={
            report.known === 0
              ? "Create a captain and give it work. Its tokens, team, and results show up here."
              : "Tokens, team runs, and routines show up here once a captain gets to work."
          }
        >
          {report.remote > 0 ? <Note>{count(report.remote, "captain")} on servers {report.remote === 1 ? "isn't" : "aren't"} included.</Note> : null}
        </Empty>
      </div>
    );
  }

  return (
    <div className="grid gap-9 px-1.5">
      {header}
      <section className="min-w-0" aria-label="Summary">
        <div className="-mx-3 grid grid-cols-2 @xl:grid-cols-4">
          <Stat
            label="Tokens"
            value={formatTokenCount(total)}
            hint={`${usageShareLabel(total, report.all_tokens)} of all local usage`}
          />
          <Stat
            label="Team share"
            value={total ? percent(report.member_tokens / total) : "—"}
            hint={`Captain ${formatTokenCount(report.captain_tokens)} · Team ${formatTokenCount(report.member_tokens)}`}
          />
          <Stat
            label="Runs finished"
            value={ended ? percent(report.runs.done / ended) : "—"}
            hint={ended ? `${report.runs.done} of ${count(ended, "member run")}` : "No finished runs"}
          />
          <Stat
            label="Median run"
            value={runLength(report.runs.median_ms)}
            hint={report.team.jobs ? `${report.team.avg_passes.toFixed(1)} passes per job` : "No team jobs"}
          />
        </div>
        <UsageSection
          className="pt-6"
          title="Tokens over time"
          flush
          action={many ? <Segmented look="flat" label="Split chart" value={mode} options={MODES} onChange={setChosen} /> : null}
        >
          <CaptainTokenChart key={`${range}-${focus?.id ?? ""}`} starts={starts} series={series} range={range} focus={mode === "captains" ? hover : null} />
        </UsageSection>
      </section>

      <CostSection report={report} />

      {!focus || report.captains.some((row) => row.id !== focus.id) ? (
        <UsageSection
          title={focus ? "This captain and its children" : "Captains"}
          flush
          action={
            focus ? null : (
              <div className="flex items-center gap-2">
                {families}
                {reload}
              </div>
            )
          }
        >
          <CaptainTable rows={report.captains} total={total} fixed={focus?.id} onOpen={onOpen} onFocus={setHover} />
        </UsageSection>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-x-14 gap-y-10 @3xl:grid-cols-2">
        <div className="grid min-w-0 grid-cols-1 gap-10">
          <TeamSection report={report} />
          <CheckSection report={report} />
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-10">
          <OutcomeSection report={report} />
          <RoutineSection report={report} />
        </div>
      </div>
      {footer}
    </div>
  );
}

function Empty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
      <span className="mb-1 text-muted">
        <Symbol name="person.2" className="size-6" />
      </span>
      <p className="m-0 text-[14px] font-medium">{title}</p>
      <p className="m-0 max-w-xs text-[12px] leading-relaxed text-muted">{text}</p>
      {children}
    </div>
  );
}
