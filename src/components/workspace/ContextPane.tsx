import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Symbol } from "../Symbol";
import {
  assembleContextPanel,
  type ContextHistoryPoint,
  type ContextPanelModel,
  type ContextRow,
} from "../../lib/context-panel";
import { contextUsageTone, formatTokenCount } from "../../lib/context";
import { parsePermissionMode } from "../../lib/permission";
import { planModeSystemLine, type PlanModeState } from "../../lib/plan";
import { providerProfile } from "../../lib/provider";
import { contextInspect, usageForConversation } from "../../lib/tauri";
import { systemPrompt } from "../../lib/turn-prompt";
import { useElementWidth } from "../../hooks/useElementWidth";
import { useMain } from "../../views/main/context";
import { useChatUsage } from "../../hooks/useLiveTurns";

const PART_COLOR: Record<string, string> = {
  thinking: "#e0b15a",
  files: "#7aa2ff",
  images: "#c6a27a",
  code: "#b39bff",
  shell: "#7dca86",
  messages: "#a1a1aa",
  tools: "#8b7cf6",
  skills: "#a8b0b8",
  system: "#9ec1f5",
  mcp: "#6ec8c4",
};

const PART_ICON: Record<string, string> = {
  thinking: "brain.fill",
  files: "doc",
  images: "photo",
  code: "chevron.left.forwardslash.chevron.right",
  shell: "terminal",
  messages: "bubble.left",
  tools: "list.bullet",
  skills: "book",
  system: "cap.effort",
  mcp: "cable.connector",
};

const PART_HINT: Record<string, string> = {
  thinking: "Reasoning sent back with the next turn",
  files: "File tools and the text they returned",
  images: "Pictures attached to the prompt",
  code: "Fenced code in the conversation",
  shell: "Commands and their output",
  messages: "The rest of the transcript",
  tools: "Definitions sent on every request",
  skills: "Skill list in the prompt",
  system: "Instructions, identity, and rules",
  mcp: "Connected server instructions",
};

const TONE_RING = {
  ok: "text-ink",
  warn: "text-warn",
  high: "text-err",
} as const;

const ITEM_HEAD: Record<string, string> = {
  tools: "Tool definition",
  skills: "Skill",
  system: "Section",
  thinking: "Turn",
  files: "File or search",
  images: "Image",
  code: "Source",
  shell: "Command",
  messages: "From",
};

type ChartMode = "added" | "total" | "cache";

const CHART_TITLE: Record<ChartMode, string> = {
  added: "Added over time",
  total: "Cumulative growth",
  cache: "Cache hit rate",
};

type Tip = {
  x: number;
  y: number;
  title: string;
  lines: string[];
  color?: string;
};

function partColor(id: string): string {
  return PART_COLOR[id] ?? "#a1a1aa";
}

export function ContextPane({ active }: { active: boolean }) {
  const {
    activeId,
    contextWindow,
    mcpServers,
    messages,
    model,
    permission,
    planMode,
    remoteWorkspace,
    skills,
    workspace,
  } = useMain();
  const [raw, setRaw] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<ContextPanelModel | null>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const messageCount = Array.isArray(messages) ? messages.length : 0;
  const live = useChatUsage(activeId) ?? null;
  const livePrompt = live?.promptTokens ?? 0;
  const liveCache = live?.cacheReadTokens ?? 0;
  const system = useMemo(() => {
    const plan = planLine(String(model ?? ""), planMode);
    return String(
      systemPrompt(
        String(workspace ?? ""),
        parsePermissionMode(permission),
        "",
        mcpServers,
        skills,
        remoteWorkspace,
        String(model ?? ""),
        plan,
      ).content ?? "",
    );
  }, [mcpServers, model, permission, planMode, remoteWorkspace, skills, workspace]);

  useEffect(() => {
    // A hidden tab does not read the prompt. Selecting it reads the current one.
    if (!active) return;
    let cancel = false;
    setLoading(true);
    const chatId = String(activeId ?? "");
    const folder = String(workspace ?? "");
    Promise.all([
      contextInspect({
        workspace: folder,
        conversationId: chatId,
        model: String(model ?? ""),
        permission: String(permission ?? ""),
        contextWindow: Number(contextWindow) || 0,
        system,
      }),
      chatId ? usageForConversation(chatId, folder).catch(() => []) : Promise.resolve([]),
    ])
      .then(([inspect, events]) => {
        if (cancel) return;
        setPanel(
          assembleContextPanel({
            inspect,
            events,
            window: Number(contextWindow) || inspect.context_window || 0,
            live: live
              ? {
                  promptTokens: live.promptTokens,
                  cacheReadTokens: live.cacheReadTokens,
                }
              : null,
          }),
        );
        setError("");
      })
      .catch((err: unknown) => {
        if (cancel) return;
        setPanel(null);
        setError(err instanceof Error ? err.message : "Could not read this context.");
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, [active, activeId, contextWindow, liveCache, livePrompt, messageCount, model, permission, system, workspace]);

  useEffect(() => {
    setPanel(null);
    setError("");
    setTip(null);
  }, [activeId, workspace]);

  const tone = contextUsageTone(panel?.percent ?? 0);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-2 pb-4" onMouseLeave={() => setTip(null)}>
        {error ? <p className="px-1 text-[12px] text-err">{error}</p> : null}
        {loading && !panel ? <p className="px-1 text-[12px] text-muted">Reading this prompt…</p> : null}
        {panel ? (
          <div className="flex flex-col divide-y divide-line/35">
            <Summary panel={panel} tone={tone} raw={raw} onRaw={() => setRaw((open) => !open)} onTip={setTip} />
            {raw ? (
              <pre className="overflow-x-auto py-4 text-[11px] leading-4 text-muted">{JSON.stringify(panel, null, 2)}</pre>
            ) : (
              <>
                <History points={panel.history} peak={panel.peakAdded} cacheHit={panel.cacheHit} rows={panel.parts} onTip={setTip} />
                <Section title="Session" total={panel.sessionTotal} rows={panel.session} onTip={setTip} />
                <Section title="Setup & rules" total={panel.setupTotal} rows={panel.setup} onTip={setTip} />
              </>
            )}
          </div>
        ) : null}
      </div>
      <TipCard tip={tip} />
    </div>
  );
}

function Group({ children }: { children: ReactNode }) {
  return <section className="py-4 first:pt-2">{children}</section>;
}

function GroupHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-5 items-center justify-between gap-2">
      <h3 className="truncate text-[11px] font-medium tracking-[0.04em] text-muted uppercase">{title}</h3>
      {children}
    </div>
  );
}

function Summary({
  panel,
  tone,
  raw,
  onRaw,
  onTip,
}: {
  panel: ContextPanelModel;
  tone: keyof typeof TONE_RING;
  raw: boolean;
  onRaw: () => void;
  onTip: (tip: Tip | null) => void;
}) {
  const free = Math.max(0, panel.window - panel.used);
  return (
    <Group>
      <div className="flex items-center gap-3">
        <UsageRing percent={panel.percent} tone={tone} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[18px] leading-6 font-semibold tabular-nums text-ink">
            {formatTokenCount(panel.used)}
            <span className="text-[13px] font-normal text-muted">{` / ${formatTokenCount(panel.window)}`}</span>
          </p>
          <p className="truncate text-[11px] leading-4 tabular-nums text-muted">{`${formatTokenCount(free)} free`}</p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 self-start">
          <button
            type="button"
            aria-pressed={raw}
            title="Show raw JSON"
            onClick={onRaw}
            className={`rounded-[6px] px-1.5 py-0.5 text-[11px] ${
              raw ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash hover:text-ink"
            }`}
          >
            Raw
          </button>
          <button
            type="button"
            aria-label="Download context JSON"
            title="Download"
            onClick={() => downloadContext(panel)}
            className="flex size-6 items-center justify-center rounded-[6px] text-muted hover:bg-wash hover:text-ink"
          >
            <Symbol name="square.and.arrow.down" className="size-3.5" />
          </button>
        </div>
      </div>
      <CompositionBar rows={panel.parts} cacheHit={panel.cacheHit} onTip={onTip} />
      <Legend rows={panel.parts} onTip={onTip} />
      <dl className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
        <Stat label="Cache hit" value={panel.cacheHit ?? "—"} />
        <Stat label="Requests" value={String(panel.history.length)} />
        <Stat label="Peak turn" value={panel.peakAdded > 0 ? `+${formatTokenCount(panel.peakAdded)}` : "—"} />
      </dl>
      {panel.scaleNote ? <p className="mt-2 text-[11px] leading-4 text-muted">{panel.scaleNote}</p> : null}
    </Group>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-muted">{label}</dt>
      <dd className="truncate text-[12px] tabular-nums text-ink">{value}</dd>
    </div>
  );
}

function Legend({ rows, onTip }: { rows: ContextRow[]; onTip: (tip: Tip | null) => void }) {
  const live = rows.filter((row) => row.tokens > 0);
  if (live.length === 0) return <p className="mt-2 text-[11px] text-muted">Nothing is in the prompt yet.</p>;
  return (
    <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
      {live.map((row) => (
        <li
          key={row.id}
          className="flex items-center gap-1.5 text-[11px] tabular-nums"
          onMouseEnter={(event) => onTip(rowTip(event, row))}
          onMouseMove={(event) => onTip(rowTip(event, row))}
          onMouseLeave={() => onTip(null)}
        >
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: partColor(row.id) }} />
          <span className="text-ink/85">{row.label}</span>
          <span className="text-muted">{row.share}</span>
        </li>
      ))}
    </ul>
  );
}

function planLine(model: string, mode: "off" | "pending" | "on"): string {
  if (!model || !providerProfile(model).planMode || mode === "off") return "";
  const state: PlanModeState = mode === "pending" ? "Pending" : "Active";
  return planModeSystemLine(state);
}

function UsageRing({ percent, tone }: { percent: number; tone: keyof typeof TONE_RING }) {
  const radius = 17;
  const turn = 2 * Math.PI * radius;
  const filled = (Math.min(100, Math.max(0, percent)) / 100) * turn;
  return (
    <div className={`relative size-11 shrink-0 ${TONE_RING[tone]}`}>
      <svg viewBox="0 0 44 44" className="size-full" aria-hidden>
        <circle cx="22" cy="22" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.14" strokeWidth="4" />
        <circle
          cx="22"
          cy="22"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={`${filled} ${turn - filled}`}
          transform="rotate(-90 22 22)"
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[11px] font-medium tabular-nums">
        {`${percent}%`}
      </span>
    </div>
  );
}

function CompositionBar({
  rows,
  cacheHit,
  onTip,
}: {
  rows: ContextRow[];
  cacheHit: string | null;
  onTip: (tip: Tip | null) => void;
}) {
  const live = rows.filter((row) => row.tokens > 0);
  const cache = cachePercent(cacheHit);
  return (
    <div className="relative mt-3 flex h-2.5 items-center">
      <div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-ink/10">
        {live.map((row) => (
          <button
            key={row.id}
            type="button"
            aria-label={`${row.label} ${row.share}`}
            className="h-full min-w-[2px] transition-opacity hover:opacity-80"
            style={{ width: `${row.width}%`, background: partColor(row.id) }}
            onMouseEnter={(event) => onTip(rowTip(event, row))}
            onMouseMove={(event) => onTip(rowTip(event, row))}
            onMouseLeave={() => onTip(null)}
          />
        ))}
      </div>
      {cache != null ? (
        <span
          title={`Cache hit ${cacheHit}`}
          className="pointer-events-none absolute inset-y-0 w-0.5 rounded-full bg-ink"
          style={{ left: `calc(${cache}% - 1px)` }}
        />
      ) : null}
    </div>
  );
}

function History({
  points,
  peak,
  cacheHit,
  rows,
  onTip,
}: {
  points: ContextHistoryPoint[];
  peak: number;
  cacheHit: string | null;
  rows: ContextRow[];
  onTip: (tip: Tip | null) => void;
}) {
  const [mode, setMode] = useState<ChartMode>("added");
  const [hover, setHover] = useState<number | null>(null);
  const compact = latestCompact(points);
  const last = points[points.length - 1];
  const first = points[0];
  return (
    <Group>
      <GroupHead title={CHART_TITLE[mode]}>
        <div className="flex shrink-0 items-center rounded-[6px] bg-ink/[0.05] p-0.5 text-[11px]" role="tablist">
          {(["added", "total", "cache"] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              onClick={() => {
                setMode(id);
                setHover(null);
                onTip(null);
              }}
              className={`rounded-[4px] px-1.5 py-px ${
                mode === id ? "bg-wash-strong text-ink shadow-[0_1px_2px_rgb(0_0_0/0.25)]" : "text-muted hover:text-ink"
              }`}
            >
              {id === "added" ? "Added" : id === "total" ? "Total" : "Cache"}
            </button>
          ))}
        </div>
      </GroupHead>
      {points.length === 0 ? (
        <p className="mt-2 text-[12px] text-muted">No requests yet.</p>
      ) : (
        <>
          <HistoryChart
            points={points}
            mode={mode}
            rows={rows}
            hover={hover}
            compact={compact}
            onHover={(index, event) => {
              setHover(index);
              if (index == null || !event) {
                onTip(null);
                return;
              }
              const point = points[index];
              onTip({
                x: event.clientX,
                y: event.clientY,
                title: `#${point.index}`,
                color: mode === "cache" ? "#8d8d92" : addedColor(index, rows),
                lines: [
                  `Added ${formatTokenCount(point.added)}`,
                  `Total ${formatTokenCount(point.total)}`,
                  `Cache ${formatRate(cacheRate(point))}`,
                ],
              });
            }}
          />
          <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] tabular-nums text-muted">
            {mode === "cache" ? (
              <>
                <span>0–100%</span>
                <span>{cacheHit ?? formatRate(last ? cacheRate(last) : 0)}</span>
                <span>{`last ${formatRate(last ? cacheRate(last) : 0)}`}</span>
              </>
            ) : (
              <>
                <span>{first ? `#${first.index} · ${formatTokenCount(first.total)}` : ""}</span>
                {mode === "added" && peak > 0 ? <span>{`peak +${formatTokenCount(peak)}`}</span> : <span />}
                {last && points.length > 1 ? (
                  <span>{`#${last.index} · ${formatTokenCount(last.total)}`}</span>
                ) : (
                  <span />
                )}
              </>
            )}
          </div>
        </>
      )}
    </Group>
  );
}

function HistoryChart({
  points,
  mode,
  rows,
  hover,
  compact,
  onHover,
}: {
  points: ContextHistoryPoint[];
  mode: ChartMode;
  rows: ContextRow[];
  hover: number | null;
  compact: { index: number; label: string } | null;
  onHover: (index: number | null, event: MouseEvent<SVGSVGElement> | null) => void;
}) {
  const [box, measured] = useElementWidth<HTMLDivElement>();
  const width = Math.max(measured, 1);
  const height = 88;
  const plotBottom = mode === "total" && compact ? height - 14 : height - 1;
  const plotTop = 6;
  const centers = pointCenters(points.length, width);
  const maxAdded = Math.max(...points.map((point) => point.added), 1);
  const maxTotal = Math.max(...points.map((point) => point.total), 1);
  const slot = width / Math.max(points.length, 1);
  const barWidth = Math.max(1, Math.min(14, slot * 0.68));

  function move(event: MouseEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / Math.max(rect.width, 1)) * width;
    let nearest = 0;
    let best = Infinity;
    centers.forEach((center, index) => {
      const distance = Math.abs(center - x);
      if (distance < best) {
        best = distance;
        nearest = index;
      }
    });
    onHover(nearest, event);
  }

  const line = points
    .map((point, index) => {
      const y = plotBottom - (point.total / maxTotal) * (plotBottom - plotTop);
      return `${centers[index]},${y}`;
    })
    .join(" ");
  const area =
    points.length > 0
      ? `${centers[0]},${plotBottom} ${line} ${centers[centers.length - 1]},${plotBottom}`
      : "";

  const compactX = compact ? (centers[compact.index] ?? width / 2) : 0;
  const compactAnchor = compactX < 48 ? "start" : compactX > width - 48 ? "end" : "middle";

  return (
    <div ref={box} className="mt-3 h-[88px] w-full">
    {measured > 0 ? (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="block cursor-crosshair overflow-visible"
      role="img"
      aria-label={CHART_TITLE[mode]}
      onMouseMove={move}
      onMouseLeave={() => onHover(null, null)}
    >
      <line x1={0} x2={width} y1={plotBottom + 0.5} y2={plotBottom + 0.5} stroke="currentColor" className="text-ink/15" />
      {[0.5, 1].map((mark) => (
        <line
          key={mark}
          x1={0}
          x2={width}
          y1={plotTop + (plotBottom - plotTop) * (1 - mark)}
          y2={plotTop + (plotBottom - plotTop) * (1 - mark)}
          stroke="currentColor"
          className="text-ink/10"
          strokeDasharray="1 3"
        />
      ))}
      {mode === "total" ? (
        <>
          <polygon points={area} fill="currentColor" className="text-ink/10" />
          <polyline points={line} fill="none" stroke="currentColor" className="text-ink" strokeWidth="1.6" />
          {points.map((point, index) => {
            const y = plotBottom - (point.total / maxTotal) * (plotBottom - plotTop);
            const hot = hover === index;
            if (!hot && index !== points.length - 1) return null;
            return <circle key={point.index} cx={centers[index]} cy={y} r={hot ? 3.2 : 2.4} fill="currentColor" className="text-ink" />;
          })}
          {compact ? (
            <text x={compactX} y={height - 2} textAnchor={compactAnchor} fill="currentColor" className="text-muted" fontSize="10">
              {compact.label}
            </text>
          ) : null}
        </>
      ) : (
        points.map((point, index) => {
          const ratio = mode === "cache" ? cacheRate(point) / 100 : point.added / maxAdded;
          const bar = Math.max(ratio > 0 ? 2 : 0, ratio * (plotBottom - plotTop));
          const hot = hover === index;
          return (
            <rect
              key={point.index}
              x={centers[index] - barWidth / 2}
              y={plotBottom - bar}
              width={barWidth}
              height={bar}
              rx={1.2}
              fill={mode === "cache" ? (hot ? "#d0d0d4" : "#8d8d92") : addedColor(index, rows)}
              opacity={hover == null || hot ? 1 : 0.45}
            />
          );
        })
      )}
      {hover != null && centers[hover] != null ? (
        <line
          x1={centers[hover]}
          x2={centers[hover]}
          y1={4}
          y2={plotBottom}
          stroke="currentColor"
          className="text-ink/25"
          strokeWidth="1"
        />
      ) : null}
    </svg>
    ) : null}
    </div>
  );
}

function Section({
  title,
  total,
  rows,
  onTip,
}: {
  title: string;
  total: number;
  rows: ContextRow[];
  onTip: (tip: Tip | null) => void;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const max = Math.max(...rows.map((row) => row.tokens), 1);
  return (
    <Group>
      <GroupHead title={title}>
        <span className="text-[12px] tabular-nums text-ink">{formatTokenCount(total)}</span>
      </GroupHead>
      <ul className="-mx-1.5 mt-1.5 flex flex-col">
        {rows.map((row) => (
          <SectionRow
            key={row.id}
            row={row}
            max={max}
            open={Boolean(open[row.id])}
            onToggle={() => setOpen((prev) => ({ ...prev, [row.id]: !prev[row.id] }))}
            onTip={onTip}
          />
        ))}
      </ul>
    </Group>
  );
}

function SectionRow({
  row,
  max,
  open,
  onToggle,
  onTip,
}: {
  row: ContextRow;
  max: number;
  open: boolean;
  onToggle: () => void;
  onTip: (tip: Tip | null) => void;
}) {
  const color = partColor(row.id);
  const span = (row.tokens / max) * 100;
  const empty = row.tokens <= 0;
  const expandable = row.items.length > 0;
  return (
    <li className={empty ? "opacity-55" : ""}>
      <button
        type="button"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        onClick={onToggle}
        className={`group w-full rounded-[6px] px-1.5 py-1.5 text-left ${expandable ? "hover:bg-wash" : "cursor-default"}`}
        onMouseEnter={(event) => onTip(rowTip(event, row))}
        onMouseMove={(event) => onTip(rowTip(event, row))}
        onMouseLeave={() => onTip(null)}
      >
        <div className="flex items-center gap-2 text-[12px]">
          <span
            className="flex size-5 shrink-0 items-center justify-center rounded-[5px]"
            style={{ color, background: `color-mix(in srgb, ${color} 14%, transparent)` }}
          >
            <Symbol name={PART_ICON[row.id] ?? "doc"} className="size-3" />
          </span>
          <span className="min-w-0 flex-1 truncate">
            <span className="text-ink">{row.label}</span>
            {row.detail ? <span className="ml-1.5 text-[11px] text-muted/80">{row.detail}</span> : null}
          </span>
          <span className="shrink-0 tabular-nums text-ink/90">{formatTokenCount(row.tokens)}</span>
          <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-muted">{row.share}</span>
          <span className={`flex w-3 shrink-0 justify-center text-muted ${expandable ? "" : "invisible"}`}>
            <Symbol
              name="chevron.right"
              className={`size-2.5 transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
            />
          </span>
        </div>
        <div className="mt-1.5 mr-5 ml-7 h-[3px] rounded-full bg-ink/[0.06]">
          {span > 0.4 ? (
            <div className="h-full rounded-full" style={{ width: `${Math.min(100, span)}%`, background: color }} />
          ) : null}
        </div>
      </button>
      {open && expandable ? <ItemList row={row} color={color} /> : null}
    </li>
  );
}

function ItemList({ row, color }: { row: ContextRow; color: string }) {
  const max = Math.max(...row.items.map((item) => item.tokens), 1);
  return (
    <ul className="mt-0.5 mb-1.5 ml-[18px] flex flex-col border-l border-line/50 pl-2.5">
      <li className="flex justify-between pt-0.5 pr-6 pb-1 text-[10px] tracking-[0.04em] text-muted/70 uppercase">
        <span>{ITEM_HEAD[row.id] ?? "Item"}</span>
        <span>Tokens</span>
      </li>
      {row.items.map((item, index) => (
        <li key={`${item.label}-${index}`} className="py-1 pr-6" title={item.label}>
          <div className="flex items-baseline gap-2 text-[11px]">
            <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink/85">{item.label}</span>
            {item.count > 1 ? (
              <span className="shrink-0 tabular-nums text-muted/80" title={`Used ${item.count} times`}>{`×${item.count}`}</span>
            ) : null}
            <span className="shrink-0 tabular-nums text-muted" title={`${item.tokens.toLocaleString()} tokens`}>
              {`${formatTokenCount(item.tokens)} tok`}
            </span>
          </div>
          <div className="mt-1 h-[2px] rounded-full bg-ink/[0.05]">
            <div
              className="h-full rounded-full opacity-70"
              style={{ width: `${Math.max(1, (item.tokens / max) * 100)}%`, background: color }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

function TipCard({ tip }: { tip: Tip | null }) {
  if (!tip) return null;
  const width = typeof window === "undefined" ? 800 : window.innerWidth;
  const height = typeof window === "undefined" ? 600 : window.innerHeight;
  const left = Math.max(8, Math.min(tip.x + 14, width - 210));
  const top = Math.max(8, Math.min(tip.y + 16, height - 108));
  return (
    <div
      role="tooltip"
      className="pointer-events-none fixed z-[80] max-w-[220px] rounded-[8px] border border-line/70 bg-panel px-2.5 py-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.35)]"
      style={{ left, top }}
    >
      <p className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
        {tip.color ? <span className="size-1.5 shrink-0 rounded-full" style={{ background: tip.color }} /> : null}
        <span className="truncate">{tip.title}</span>
      </p>
      {tip.lines.map((line, index) => (
        <p key={index} className="text-[11px] leading-4 text-muted">
          {line}
        </p>
      ))}
    </div>
  );
}

function rowTip(event: MouseEvent, row: ContextRow): Tip {
  const lines = [`${row.share} of this prompt`, formatTokenCount(row.tokens)];
  if (row.detail) lines.push(row.detail);
  const hint = PART_HINT[row.id];
  if (hint) lines.push(hint);
  return { x: event.clientX, y: event.clientY, title: row.label, lines, color: partColor(row.id) };
}

function cachePercent(hit: string | null): number | null {
  if (!hit) return null;
  const value = Number(hit.replace("%", ""));
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(100, value);
}

function cacheRate(point: ContextHistoryPoint): number {
  if (point.total <= 0) return 0;
  return Math.min(100, (point.cache / point.total) * 100);
}

function formatRate(rate: number): string {
  if (rate >= 99.95) return "100%";
  if (rate <= 0) return "0%";
  return `${rate.toFixed(2)}%`;
}

function pointCenters(count: number, width: number): number[] {
  if (count <= 1) return [width / 2];
  const slot = width / count;
  return Array.from({ length: count }, (_, index) => slot * index + slot / 2);
}

function addedColor(index: number, rows: ContextRow[]): string {
  const colors = rows.filter((row) => row.tokens > 0).map((row) => partColor(row.id));
  if (colors.length === 0) return "#c8c8cc";
  return colors[index % colors.length];
}

function latestCompact(points: ContextHistoryPoint[]): { index: number; label: string } | null {
  let found: { index: number; label: string } | null = null;
  for (let index = 1; index < points.length; index++) {
    const dropped = points[index - 1].total - points[index].total;
    if (dropped > 500) found = { index, label: `compact ${formatTokenCount(dropped)}` };
  }
  return found;
}

function downloadContext(panel: ContextPanelModel) {
  const blob = new Blob([JSON.stringify(panel, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "context.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
