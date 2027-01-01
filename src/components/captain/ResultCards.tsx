import { useId, useState } from "react";
import { chartValue, findingsRequest, splitPathLine, type ChartPoint, type Finding, type Plan, type PlanStep, type ResultCard, type Severity, type Stat } from "../../lib/captain-cards";
import { projectPath } from "../../lib/captain-member";
import { cn } from "../../lib/cn";
import { fileBaseName } from "../../lib/file-icon";
import { ChatMarkdown } from "../ChatMarkdown";
import { FileIcon } from "../FileIcon";
import { GridLoader } from "../GridLoader";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { Chevron, FileChip, Panel, PanelHead, Pill, Quiet, Tick, useFeed, useSent } from "./FeedBits";

const STEP_COLOR: Record<PlanStep["status"], string> = { done: "bg-ok", active: "bg-accent", skipped: "bg-ink/25", todo: "bg-ink/10" };
const STEP_SAID: Record<PlanStep["status"], string> = { done: "done:", active: "In progress:", skipped: "skipped:", todo: "To do:" };

type MemberLink = (name: string) => (() => void) | undefined;

/** Small steps joined by a line, for cards in the feed. */
function CompactSteps({ plan, moving, onMember }: { plan: Plan; moving: boolean; onMember?: MemberLink }) {
  return (
    <ol className="m-0 flex list-none flex-col p-0">
      {plan.steps.map((step, i) => {
        const open = step.member ? onMember?.(step.member) : undefined;
        return (
          <li key={i} className="relative flex items-start gap-2 py-[3px] text-[12px] leading-[18px]">
            {i < plan.steps.length - 1 ? <span aria-hidden className="absolute top-5 -bottom-1 left-[6.5px] w-px bg-ink/[0.12]" /> : null}
            <span className="flex h-[18px] w-3.5 shrink-0 items-center justify-center">
              {step.status === "done" ? (
                <Symbol name="checkmark.circle.fill" className="size-3 text-ok/70" />
              ) : step.status === "active" ? (
                moving ? <GridLoader size={10} label="In progress" /> : <span className="size-2 rounded-full bg-accent ring-2 ring-accent/20" />
              ) : step.status === "skipped" ? (
                <span className="h-[1.5px] w-2 rounded-full bg-ink/25" />
              ) : (
                <span className="size-2.5 rounded-full shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-ink)_25%,transparent)]" />
              )}
            </span>
            <span className="sr-only">{STEP_SAID[step.status]}</span>
            <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", step.status === "active" ? "font-medium text-ink" : step.status === "todo" ? "text-ink/70" : "text-muted", step.status === "skipped" && "line-through")}>
              {step.text}
            </span>
            {step.member ? (
              open ? (
                <button type="button" title={`Open ${step.member}`} onClick={open} className={cn("ml-2 max-w-[40%] shrink-0 cursor-pointer truncate rounded-[5px] bg-ink/[0.06] px-1.5 text-[11px] leading-[18px] text-ink/70 hover:bg-ink/[0.12] hover:text-ink", controlTransition, focusRing)}>
                  {step.member}
                </button>
              ) : (
                <span className="ml-2 max-w-[40%] shrink-0 truncate text-[11px] text-muted">{step.member}</span>
              )
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

export function PlanSteps({ plan, moving, onMember, compact = false }: { plan: Plan; moving: boolean; onMember?: MemberLink; compact?: boolean }) {
  if (compact) return <CompactSteps plan={plan} moving={moving} onMember={onMember} />;
  return (
    <ol className="m-0 flex list-none flex-col gap-0.5 p-0">
      {plan.steps.map((step, i) => {
        const open = step.member ? onMember?.(step.member) : undefined;
        return (
          <li key={i} className="flex min-h-7 items-start gap-2.5 py-1 text-[13px] leading-5">
            <span className="flex h-5 w-4 shrink-0 items-center justify-center">
              {step.status === "done" ? (
                <Symbol name="checkmark.circle.fill" className="size-4 text-ok" />
              ) : step.status === "active" ? (
                moving ? <GridLoader size={12} label="In progress" /> : <span className="size-2.5 rounded-full bg-accent ring-3 ring-accent/20" />
              ) : step.status === "skipped" ? (
                <Symbol name="minus" className="size-3.5 text-muted/60" />
              ) : (
                <span className="size-3.5 rounded-full shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--color-ink)_25%,transparent)]" />
              )}
            </span>
            <span className="sr-only">{step.status === "active" ? "In progress:" : step.status === "todo" ? "To do:" : `${step.status}:`}</span>
            <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", step.status === "active" ? "font-medium text-ink" : step.status === "todo" ? "text-ink/75" : "text-muted", step.status === "skipped" && "line-through")}>
              {step.text}
            </span>
            {step.member ? (
              open ? (
                <button type="button" onClick={open} className={cn("max-w-40 shrink-0 cursor-pointer truncate rounded-full bg-ink/[0.06] px-2 text-[11px] leading-5 text-ink/75 hover:bg-ink/[0.12] hover:text-ink", focusRing)}>
                  {step.member}
                </button>
              ) : (
                <span className="max-w-40 shrink-0 truncate text-[11px] leading-5 text-muted">{step.member}</span>
              )
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

/** `mini` is a short bar that sits beside a title. */
export function PlanBar({ plan, mini = false }: { plan: Plan; mini?: boolean }) {
  // Too many gaps would leave no bar.
  const joined = mini && plan.steps.length > 8;
  return (
    <span className={cn("flex", mini ? "h-[3px] w-12 shrink-0" : "h-1", joined ? "overflow-hidden rounded-full" : "gap-0.5")} role="progressbar" aria-label={plan.title} aria-valuemin={0} aria-valuemax={plan.steps.length} aria-valuenow={plan.done}>
      {plan.steps.map((step, i) => (
        <span key={i} className={cn("flex-1 transition-colors duration-300", !joined && "rounded-full", STEP_COLOR[step.status])} />
      ))}
    </span>
  );
}

export function PlanCard({ plan }: { plan: Plan }) {
  const feed = useFeed();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? !plan.finished;
  const moving = feed.busy || feed.live.length > 0;
  return (
    <Panel compact className={cn("w-fit max-w-[min(100%,26rem)]", open && "min-w-[min(100%,20rem)]")}>
      <button type="button" aria-expanded={open} onClick={() => setToggled(!open)} className={cn("group/plan flex h-8 w-full cursor-pointer items-center gap-2 rounded-[12px] px-2.5 text-left", focusRing)}>
        <Symbol name={plan.finished ? "checkmark.circle.fill" : "checklist"} className={cn("size-3.5 shrink-0", plan.finished ? "text-ok" : "text-muted")} />
        <span className="min-w-0 flex-1 truncate pr-2 font-medium text-ink">{plan.title}</span>
        {plan.finished ? null : <PlanBar plan={plan} mini />}
        <span className="shrink-0 text-[11.5px] text-muted tabular-nums">
          {plan.done}/{plan.steps.length}
        </span>
        <Chevron open={open} className="text-muted group-hover/plan:text-ink" />
      </button>
      {open ? (
        <div className="px-2.5 pb-2">
          <PlanSteps
            compact
            plan={plan}
            moving={moving}
            onMember={(name) => {
              const id = feed.memberNamed(name);
              return id ? () => feed.openMember(id) : undefined;
            }}
          />
        </div>
      ) : null}
    </Panel>
  );
}

const CARD_ICON: Record<ResultCard["kind"], string> = { stats: "gauge.medium", chart: "chart.bars", findings: "list.bullet", files: "doc" };

/** `from` names the member whose card this is. `nested` draws it inside that member's card. */
export function DataCard({ id, card, from = "", nested = false }: { id: string; card: ResultCard; from?: string; nested?: boolean }) {
  const body = (
    <>
      <PanelHead icon={card.kind === "chart" && card.chart === "line" ? "chart.xyaxis.line" : CARD_ICON[card.kind]} title={card.title} className={nested ? "px-3 py-1.5" : undefined}>
        {card.kind === "findings" ? <span className="text-[12px] text-muted tabular-nums">{card.findings.length}</span> : null}
      </PanelHead>
      <div className={nested ? "px-3 pb-3" : "px-3.5 pb-3.5"}>
        {card.kind === "stats" ? <Stats stats={card.stats} /> : null}
        {card.kind === "chart" ? <Chart points={card.points} unit={card.unit} line={card.chart === "line"} title={card.title} /> : null}
        {card.kind === "findings" ? <Findings id={id} card={card} from={from} /> : null}
        {card.kind === "files" ? <Files files={card.files} /> : null}
        {card.note ? <p className="m-0 mt-2.5 text-[12px] leading-relaxed text-muted">{card.note}</p> : null}
      </div>
    </>
  );
  return nested ? (
    <section aria-label={card.title} className="rounded-[12px] bg-ink/[0.04]">
      {body}
    </section>
  ) : (
    <Panel>{body}</Panel>
  );
}

const TONE: Record<Stat["tone"], string> = { good: "text-ok", bad: "text-err", neutral: "text-muted" };

function Stats({ stats }: { stats: Stat[] }) {
  return (
    <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] gap-2">
      {stats.map((stat, i) => (
        <div key={i} className="flex min-w-0 flex-col gap-0.5 rounded-[10px] bg-ink/[0.05] px-3 py-2.5">
          <dt className="truncate text-[12px] text-muted" title={stat.label}>
            {stat.label}
          </dt>
          <dd className="m-0 flex flex-wrap items-baseline gap-x-2">
            <span className={cn("text-[20px] leading-7 font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]", stat.change || stat.tone === "neutral" ? "text-ink" : TONE[stat.tone])}>{stat.value}</span>
            {stat.change ? <span className={cn("text-[12px] font-medium tabular-nums", TONE[stat.tone])}>{stat.change}</span> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Chart({ points, unit, line, title }: { points: ChartPoint[]; unit: string; line: boolean; title: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const fill = useId();
  const values = points.map((p) => p.value);
  const top = Math.max(...values);
  const bottom = Math.min(...values);
  // Bars grow from zero. Lines may zoom in on the range.
  const pad = (top - bottom || Math.abs(top) || 1) * 0.12;
  const lo = line ? bottom - pad : Math.min(0, bottom);
  const hi = line ? top + pad : Math.max(0, top) || (bottom < 0 ? 0 : 1);
  const y = (v: number) => 100 - ((v - lo) / (hi - lo || 1)) * 100;
  const x = (i: number) => ((i + 0.5) / points.length) * 100;
  const at = hover ?? points.length - 1;
  const shown = points[Math.min(at, points.length - 1)];
  const path = points.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join(" ");
  const every = points.length <= 8 ? 1 : Math.ceil(points.length / 6);
  return (
    <div>
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-[20px] leading-7 font-semibold tracking-tight text-ink tabular-nums">{chartValue(shown.value, unit)}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{shown.label}</span>
        <Quiet onClick={() => setTable(!table)} expanded={table} className="-mr-1.5 self-center">
          {table ? "Chart" : "Table"}
        </Quiet>
      </div>
      {table ? (
        <div className="max-h-56 overflow-auto">
          <table className="w-full border-collapse text-[12px]">
            <caption className="sr-only">{title}</caption>
            <tbody>
              {points.map((p, i) => (
                <tr key={i} className="border-t border-ink/[0.07] first:border-0">
                  <th scope="row" className="py-1 text-left font-normal text-ink/80">{p.label}</th>
                  <td className="py-1 text-right text-ink tabular-nums">{p.value.toLocaleString()} {unit}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <div
            role="slider"
            tabIndex={0}
            aria-label={title}
            aria-valuemin={1}
            aria-valuemax={points.length}
            aria-valuenow={at + 1}
            aria-valuetext={`${shown.label}: ${chartValue(shown.value, unit)}`}
            className={cn("relative h-36 rounded-[6px]", focusRing)}
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              setHover(Math.max(0, Math.min(points.length - 1, Math.floor(((event.clientX - box.left) / box.width) * points.length))));
            }}
            onPointerLeave={() => setHover(null)}
            onBlur={() => setHover(null)}
            onKeyDown={(event) => {
              const by = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
              if (!by) return;
              event.preventDefault();
              setHover(Math.max(0, Math.min(points.length - 1, at + by)));
            }}
          >
            {[0, 50, 100].map((g) => (
              <span key={g} className="absolute inset-x-0 h-px bg-ink/[0.07]" style={{ top: `${g}%` }} />
            ))}
            {line ? (
              <>
                <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible text-accent" aria-hidden>
                  <defs>
                    <linearGradient id={fill} x1="0" x2="0" y1="0" y2="1">
                      <stop offset="0" stopColor="currentColor" stopOpacity="0.25" />
                      <stop offset="1" stopColor="currentColor" stopOpacity="0" />
                    </linearGradient>
                  </defs>
                  <path d={`${path} L${x(points.length - 1)},100 L${x(0)},100 Z`} fill={`url(#${fill})`} />
                  <path d={path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                </svg>
                <span className="absolute inset-y-0 w-px bg-ink/15" style={{ left: `${x(at)}%` }} />
                <span className="absolute size-2.5 -translate-1/2 rounded-full bg-accent ring-2 ring-canvas" style={{ left: `${x(at)}%`, top: `${y(shown.value)}%` }} />
              </>
            ) : (
              <div className={cn("absolute inset-0 flex", points.length > 24 ? "gap-px" : "gap-1")}>
                {points.map((p, i) => {
                  const a = y(Math.max(0, p.value));
                  const b = y(Math.min(0, p.value));
                  return (
                    <div key={i} className="relative flex-1">
                      <span
                        className={cn("absolute left-1/2 w-full max-w-12 -translate-x-1/2 rounded-[4px] transition-colors", i === at ? "bg-accent" : "bg-accent/45")}
                        style={{ top: `${a}%`, height: `max(2px, ${b - a}%)` }}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="relative mt-1.5 h-4 text-[11px] leading-4 text-muted" aria-hidden>
            {points.map((p, i) =>
              i % every === 0 ? (
                <span key={i} className="absolute -translate-x-1/2 truncate px-0.5 text-center" style={{ left: `${Math.min(94, Math.max(6, x(i)))}%`, maxWidth: `${Math.max(12, (every / points.length) * 100)}%` }}>
                  {p.label}
                </span>
              ) : null,
            )}
          </div>
        </>
      )}
    </div>
  );
}

const SEVERITY: Record<Severity, { label: string; dot: string }> = {
  high: { label: "High", dot: "bg-err" },
  medium: { label: "Medium", dot: "bg-warn" },
  low: { label: "Low", dot: "bg-accent" },
  info: { label: "", dot: "bg-muted/60" },
};
const FEW = 5;

function Findings({ id, card, from }: { id: string; card: Extract<ResultCard, { kind: "findings" }>; from: string }) {
  const { send, chatId } = useFeed();
  const [picked, setPicked] = useState<number[]>([]);
  const [all, setAll] = useState(false);
  const [sent, setSent] = useSent(`${chatId}:${id}`);
  const rows = all || card.findings.length <= FEW + 1 ? card.findings : card.findings.slice(0, FEW);
  const toggle = (i: number) => setPicked((now) => (now.includes(i) ? now.filter((n) => n !== i) : [...now, i]));
  const submit = (which: number[]) => {
    if (!send || !which.length) return;
    const chosen = [...which].sort((a, b) => a - b).map((i) => card.findings[i]);
    send(findingsRequest(card, chosen, from));
    setSent(chosen.map((row) => row.title));
    setPicked([]);
  };
  const single = card.findings.length === 1;
  const choosing = Boolean(send) && !sent && !single;
  return (
    <div>
      <ul className="-mx-2 my-0 flex list-none flex-col p-0">
        {rows.map((row, i) => (
          <FindingRow key={i} row={row} on={picked.includes(i)} done={Boolean(sent?.includes(row.title))} onToggle={choosing ? () => toggle(i) : undefined} />
        ))}
      </ul>
      {rows.length < card.findings.length ? (
        <Quiet onClick={() => setAll(true)} className="mt-1 -ml-1.5">
          Show {card.findings.length - rows.length} more
        </Quiet>
      ) : null}
      {sent ? (
        <div className="mt-2 flex items-center gap-1.5 text-[12px] text-muted">
          <Symbol name="checkmark" className="size-3 text-ok" />
          <span className="flex-1">Asked to {card.action.toLowerCase()} {single ? "this" : sent.length === 1 ? "1 item" : `${sent.length} items`}</span>
          {send ? <Quiet onClick={() => setSent(null)} className="-mr-1.5">Choose again</Quiet> : null}
        </div>
      ) : send ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {single ? (
            <Pill solid onClick={() => submit([0])}>{card.action}</Pill>
          ) : (
            <>
              <Pill solid disabled={!picked.length} onClick={() => submit(picked)}>
                {picked.length ? `${card.action} ${picked.length} selected` : `${card.action} selected`}
              </Pill>
              {picked.length < card.findings.length ? (
                <Pill
                  onClick={() => {
                    setAll(true);
                    setPicked(card.findings.map((_, i) => i));
                  }}
                >
                  Select all
                </Pill>
              ) : (
                <Pill onClick={() => setPicked([])}>Clear</Pill>
              )}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function FindingRow({ row, on, done, onToggle }: { row: Finding; on: boolean; done: boolean; onToggle?: () => void }) {
  const [open, setOpen] = useState(false);
  const tone = SEVERITY[row.severity];
  const long = row.detail.length > 140 || row.detail.includes("\n");
  const head = (
    <>
      <span className="flex h-5 shrink-0 items-center">
        {onToggle ? <Tick on={on} /> : done ? <Symbol name="checkmark" className="size-3.5 text-ok" /> : <span className={cn("mx-1 size-2 rounded-full", tone.dot)} />}
      </span>
      <span className="min-w-0 flex-1 text-[13px] leading-5 font-medium text-ink [overflow-wrap:anywhere]">{row.title}</span>
      {tone.label ? (
        <span className="flex h-5 shrink-0 items-center gap-1.5 text-[11px] text-muted">
          {onToggle ? <span className={cn("size-1.5 rounded-full", tone.dot)} /> : null}
          {tone.label}
        </span>
      ) : null}
    </>
  );
  return (
    <li className={cn("rounded-[8px] px-2 py-1.5", on && "bg-ink/[0.05]")}>
      {onToggle ? (
        <button type="button" role="checkbox" aria-checked={on} onClick={onToggle} className={cn("flex w-full cursor-pointer items-start gap-2.5 rounded-[6px] text-left", focusRing)}>
          {head}
        </button>
      ) : (
        <div className="flex items-start gap-2.5">{head}</div>
      )}
      {row.detail || row.path ? (
        <div className="mt-0.5 flex flex-col items-start gap-1 pl-[26px]">
          {row.detail ? (
            open ? (
              <ChatMarkdown text={row.detail} className="member-text text-[12px] leading-[1.55] text-muted" />
            ) : (
              <p className="m-0 line-clamp-2 text-[12px] leading-[1.55] text-muted [overflow-wrap:anywhere]">{row.detail.replace(/`|\*\*/g, "")}</p>
            )
          ) : null}
          {row.path || long ? (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              {row.path ? <FileChip path={row.path} /> : null}
              {long ? (
                <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn("cursor-pointer rounded-[4px] text-[12px] font-medium text-muted hover:text-ink", focusRing)}>
                  {open ? "Less" : "More"}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function Files({ files }: { files: { path: string; note: string }[] }) {
  const { home, openFile } = useFeed();
  return (
    <ul className="-mx-2 my-0 flex list-none flex-col p-0">
      {files.map((file, i) => {
        const { path, line } = splitPathLine(file.path);
        const target = projectPath(path, home);
        const shown = target || path;
        const cut = shown.lastIndexOf("/");
        return (
          <li key={i}>
            <button
              type="button"
              title={file.path}
              disabled={!openFile || !target}
              onClick={() => openFile?.(target)}
              className={cn("group/f flex w-full cursor-pointer items-start gap-2.5 rounded-[8px] px-2 py-1.5 text-left hover:bg-wash disabled:cursor-default disabled:hover:bg-transparent", controlTransition, focusRing)}
            >
              <FileIcon name={fileBaseName(shown)} className="mt-[3px] size-3.5 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2 leading-5">
                  <span className="max-w-full shrink-0 truncate text-[13px] text-ink">
                    {fileBaseName(shown)}
                    {line ? <span className="text-muted">:{line}</span> : null}
                  </span>
                  {cut > 0 ? <span className="min-w-0 truncate text-[11px] text-muted">{shown.slice(0, cut)}</span> : null}
                </span>
                {file.note ? <span className="block text-[12px] leading-[1.5] text-muted">{file.note}</span> : null}
              </span>
              {openFile && target ? <Symbol name="arrow.up.forward" className="mt-1 size-3 shrink-0 text-muted opacity-0 group-hover/f:opacity-100 group-focus-visible/f:opacity-100" /> : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
