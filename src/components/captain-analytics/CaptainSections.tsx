import {
  checkTrend,
  count,
  endedRuns,
  levelLabel,
  needRows,
  originLabel,
  PASS_SPREAD,
  percent,
  roleLabel,
  routineOutcome,
  ROUTINE_OUTCOMES,
  runLength,
  trackingCover,
  type CaptainAnalytics,
  type RunOutcomes,
} from "../../lib/captain-analytics";
import { formatTokenCount } from "../../lib/context";
import { UsageSection } from "../../views/usage/UsageChrome";
import { join, ListRow, MiniTable, Note, SplitBar, SubHead } from "./AnalyticsBits";

const ink = (pct: number) => `color-mix(in srgb, var(--color-ink) ${pct}%, transparent)`;
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

type Props = { report: CaptainAnalytics };

export function TeamSection({ report }: Props) {
  const { team } = report;
  const byTokens = report.member_tokens > 0;
  return (
    <UsageSection title="Team activity" action={team.members ? `${count(team.members, "member")} · ${count(team.runs, "run")}` : null}>
      {team.members === 0 ? (
        <Note>No members ran in this range.</Note>
      ) : (
        <div className="grid grid-cols-1 gap-6">
          <MiniTable
            heads={["Members", "Runs", "Tokens"]}
            rows={team.roles.map((row) => ({
              key: row.key,
              label: roleLabel(row.key),
              share: byTokens ? ratio(row.tokens, report.member_tokens) : ratio(row.runs, team.runs),
              cells: [row.members, row.runs, formatTokenCount(row.tokens)],
            }))}
          />
          {team.jobs > 0 ? (
            <div>
              <SubHead aside={`${team.avg_passes.toFixed(1)} avg across ${count(team.jobs, "job")}`}>Passes per job</SubHead>
              <SplitBar
                parts={team.spread.map((value, i) => ({
                  key: String(i),
                  label: PASS_SPREAD[i]!,
                  value,
                  color: `color-mix(in srgb, var(--color-accent) ${[25, 50, 75, 100][i]}%, transparent)`,
                }))}
              />
              <div className="mt-3">
                <Note>
                  A job is one request (yours, a routine, or a handoff) with the follow-ups it caused and later messages that continue its open plan. Each member run is a pass.
                </Note>
              </div>
            </div>
          ) : null}
          {team.longest[0] && team.longest[0].passes > 1 ? (
            <div>
              <SubHead>Jobs with the most passes</SubHead>
              {team.longest
                .filter((job) => job.passes > 1)
                .map((job, i) => (
                  <ListRow
                    key={i}
                    title={job.title || "Earlier work"}
                    sub={join(!report.focus && job.captain, originLabel(job.origin), day(job.at))}
                    right={join(count(job.passes, "pass", "passes"), count(job.members, "member"))}
                  />
                ))}
            </div>
          ) : null}
        </div>
      )}
    </UsageSection>
  );
}

function OutcomeBlock({ title, runs, empty }: { title: string; runs: RunOutcomes; empty: string }) {
  const ended = endedRuns(runs);
  return (
    <div>
      <SubHead aside={join(ended > 0 && `${percent(runs.done / ended)} finished`, runs.running > 0 && `${runs.running} running`)}>{title}</SubHead>
      {ended === 0 ? (
        <Note>{empty}</Note>
      ) : (
        <>
          <SplitBar
            parts={[
              { key: "done", label: "Finished", value: runs.done, color: "var(--color-ok)" },
              { key: "failed", label: "Failed", value: runs.failed, color: "var(--color-err)" },
              { key: "stopped", label: "Stopped", value: runs.stopped, color: ink(30) },
            ]}
          />
          {runs.median_ms != null ? (
            <p className="m-0 mt-3 text-[12px] text-muted tabular-nums">
              Median <span className="text-ink">{runLength(runs.median_ms)}</span> · 9 in 10 within{" "}
              <span className="text-ink">{runLength(runs.p90_ms)}</span>
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

export function OutcomeSection({ report }: Props) {
  const cover = trackingCover(report);
  return (
    <UsageSection title="Success and speed">
      <div className="grid grid-cols-1 gap-6">
        <OutcomeBlock title="Member runs" runs={report.runs} empty="No member runs ended in this range." />
        <div className="grid gap-3">
          <OutcomeBlock
            title="Captain turns"
            runs={report.turns}
            empty={cover.partial ? `Tracking started ${cover.since}. Turns from then on show up here.` : "No captain turns ended in this range."}
          />
          {cover.partial && endedRuns(report.turns) > 0 ? <Note>Tracking of captain turns started {cover.since}.</Note> : null}
        </div>
      </div>
    </UsageSection>
  );
}

const LEVEL_COLORS: Record<string, string> = {
  none: ink(30),
  light: "var(--color-ok)",
  full: "var(--color-warn)",
  unset: ink(45),
  unknown: ink(20),
};

export function CheckSection({ report }: Props) {
  const { checks, member_tokens: members, team } = report;
  const trend = checkTrend(checks.earlier, checks.later);
  const levelTokens = checks.levels.reduce((sum, row) => sum + row.tokens, 0);
  const levelRuns = checks.levels.reduce((sum, row) => sum + row.runs, 0);
  return (
    <UsageSection title="Verification effort">
      {team.members === 0 ? (
        <Note>No member work in this range.</Note>
      ) : (
        <div className="grid grid-cols-1 gap-6">
          <div>
            <SubHead aside={`${count(checks.runs, "run")} · ${formatTokenCount(checks.tokens)} tokens`}>Testers and reviewers</SubHead>
            <p className="m-0 text-[20px] leading-none font-semibold tracking-tight tabular-nums">
              {percent(ratio(checks.tokens, members))}
              <span className="ml-1.5 text-[12px] font-normal tracking-normal text-muted">of team tokens</span>
            </p>
            <p className={`m-0 mt-2 text-[12px] ${trend?.tone === "good" ? "text-ok" : trend?.tone === "bad" ? "text-warn" : "text-muted"}`}>
              {trend?.text ??
                (checks.roles.length
                  ? checks.roles.map((row) => `${roleLabel(row.key)} ${formatTokenCount(row.tokens)}`).join(" · ")
                  : "No separate testers or reviewers ran.")}
            </p>
          </div>
          {checks.levels.length ? (
            <div>
              <SubHead aside="Builders and testers">Check level per pass</SubHead>
              <MiniTable
                heads={["Passes", "Median", "Tokens"]}
                rows={checks.levels.map((row) => ({
                  key: row.key,
                  label: levelLabel(row.key),
                  color: LEVEL_COLORS[row.key],
                  share: levelTokens > 0 ? ratio(row.tokens, levelTokens) : ratio(row.runs, levelRuns),
                  cells: [row.runs, runLength(row.median_ms), formatTokenCount(row.tokens)],
                }))}
              />
            </div>
          ) : (
            <Note>No builder or tester passes in this range.</Note>
          )}
        </div>
      )}
    </UsageSection>
  );
}

export function RoutineSection({ report }: Props) {
  const { routines, needs } = report;
  const cover = trackingCover(report);
  const parts = ROUTINE_OUTCOMES.map((row) => ({ ...row, value: routines.outcomes[row.key] ?? 0 })).filter((row) => row.value > 0);
  const answers = join(
    needs.allowed > 0 && `${needs.allowed} allowed`,
    needs.denied > 0 && `${needs.denied} denied`,
    needs.unanswered > 0 && `${needs.unanswered} unanswered`,
    needs.wait_ms != null && `answered in ${runLength(needs.wait_ms)}`,
  );
  return (
    <UsageSection title="Routines and approvals">
      <div className="grid grid-cols-1 gap-6">
        <div>
          <SubHead aside={routines.runs ? count(routines.runs, "run") : null}>Routine runs</SubHead>
          {routines.runs === 0 ? (
            <Note>No routines ran in this range.</Note>
          ) : (
            <>
              <SplitBar parts={parts} />
              <div className="mt-3">
                {routines.rows.slice(0, 5).map((row) => (
                  <ListRow
                    key={row.id}
                    title={row.title || "Routine"}
                    sub={join(!report.focus && row.captain, `Last: ${routineOutcome(row.last).label}, ${day(row.last_at)}`)}
                    right={join(count(row.runs, "run"), row.failed > 0 && `${row.failed} failed`)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
        <div>
          <SubHead aside={needs.total ? count(needs.total, "time") : null}>Needed you</SubHead>
          <div className="grid gap-2">
            {needRows(needs, cover.partial).map((row) => (
              <div key={row.key} className="text-[12px]">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate text-muted">{row.label}</span>
                  <span className={row.untracked ? "text-muted" : "tabular-nums"}>{row.untracked ? "—" : row.value}</span>
                </div>
                {row.key === "approval" && answers ? <div className="mt-0.5 text-[11px] text-muted">{answers}</div> : null}
              </div>
            ))}
          </div>
          {cover.partial ? (
            <div className="mt-3">
              <Note>Tracking of approvals, credential prompts, and stalled child captains started {cover.since}.</Note>
            </div>
          ) : null}
        </div>
      </div>
    </UsageSection>
  );
}
