import { useId, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useElementWidth } from "../../../hooks/useElementWidth";
import { cn } from "../../../lib/cn";
import { formatTokenCount } from "../../../lib/context";
import type { ContextPanelModel } from "../../../lib/context-panel";
import {
  changeLabel,
  growthBars,
  niceCeiling,
  plural,
  sizeCeiling,
  tokensLabel,
  type ContextGrowth,
  type ContextStep,
  type GrowthBar,
} from "../../../lib/context-view";
import { formatRelativeAge } from "../../../lib/relative-time";
import { Segmented } from "../../ui";
import { focusRing } from "../../ui/styles";
import { Section, surface } from "./bits";

type Mode = "size" | "added";
const MODES = [
  { id: "size", label: "Total" },
  { id: "added", label: "Per step" },
] as const;

const HEIGHT = 120;
const TOP = 8;

function when(iso: string | undefined): string {
  const age = iso ? formatRelativeAge(iso) : "";
  if (!age) return "";
  return age === "now" ? "just now" : `${age} ago`;
}

export function ContextHistory({ panel, growth }: { panel: ContextPanelModel; growth: ContextGrowth }) {
  const [mode, setMode] = useState<Mode>("size");
  const [hover, setHover] = useState<number | null>(null);
  const [box, width] = useElementWidth<HTMLDivElement>();
  const { steps } = growth;
  const bars = growthBars(steps, Math.max(10, width / 5));
  const slots = mode === "size" ? steps.length : bars.length;
  const at = hover != null && hover < slots ? hover : null;
  const peak = steps.reduce((max, step) => Math.max(max, step.total), 0);
  const ceiling =
    mode === "size"
      ? sizeCeiling(peak, panel.window, panel.compactAt)
      : niceCeiling(bars.reduce((max, bar) => Math.max(max, bar.added), 0));
  const mark = mode === "size" && panel.compactAt > 0 && panel.compactAt < ceiling ? panel.compactAt : 0;

  function move(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(rect.width, 1)));
    setHover(mode === "size" ? Math.round(share * (slots - 1)) : Math.min(slots - 1, Math.floor(share * slots)));
  }

  function key(event: KeyboardEvent<HTMLDivElement>) {
    const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (event.key === "Escape") setHover(null);
    if (!delta) return;
    event.preventDefault();
    setHover(Math.min(slots - 1, Math.max(0, (at ?? slots - 1) + delta)));
  }

  const readout = describe(mode, at, steps, bars, growth, panel.compacted);
  const y = (value: number) => TOP + (1 - Math.min(1, value / ceiling)) * (HEIGHT - TOP);
  const first = when(steps[0]?.at);

  return (
    <Section
      title="How it grew"
      note="Each step is one call to the model. One message can take many steps."
      aside={
        <Segmented
          label="Chart view"
          look="flat"
          value={mode}
          options={MODES}
          onChange={(next) => {
            setMode(next);
            setHover(null);
          }}
        />
      }
    >
      <div className={cn(surface, "overflow-hidden")}>
        <div className="px-4 pt-3 pb-3">
          <div className="mb-2 h-10">
            <p className="truncate text-[14px] leading-5 font-medium text-ink tabular-nums">{readout.value}</p>
            <p className="truncate text-[12px] leading-5 text-muted tabular-nums">{readout.detail}</p>
          </div>
          <div className="flex gap-2">
            <div className="relative w-8 shrink-0 text-right text-[10px] leading-none text-muted tabular-nums" style={{ height: HEIGHT }} aria-hidden>
              <span className="absolute right-0 -translate-y-1/2" style={{ top: y(ceiling) }}>{formatTokenCount(ceiling)}</span>
              <span className="absolute right-0 -translate-y-1/2" style={{ top: y(ceiling / 2) }}>{formatTokenCount(ceiling / 2)}</span>
              <span className="absolute right-0 -translate-y-1/2" style={{ top: HEIGHT }}>0</span>
            </div>
            <div className="min-w-0 flex-1">
              <div
                ref={box}
                tabIndex={0}
                role="img"
                aria-label={`${mode === "size" ? "Context size over" : "Tokens added in each of"} ${plural(steps.length, "step")}. Now ${tokensLabel(panel.used)}. Use the arrow keys to inspect steps.`}
                className={cn("relative cursor-crosshair touch-none rounded-[4px]", focusRing)}
                style={{ height: HEIGHT }}
                onPointerMove={move}
                onPointerDown={move}
                onPointerLeave={() => setHover(null)}
                onKeyDown={key}
                onBlur={() => setHover(null)}
              >
                <span className="absolute inset-x-0 border-t border-dashed border-ink/[0.08]" style={{ top: y(ceiling) }} />
                <span className="absolute inset-x-0 border-t border-dashed border-ink/[0.08]" style={{ top: y(ceiling / 2) }} />
                <span className="absolute inset-x-0 bottom-0 border-t border-ink/15" />
                {width > 0 ? (
                  mode === "size" ? (
                    <SizeChart steps={steps} width={width} y={y} at={at} />
                  ) : (
                    <AddedChart bars={bars} width={width} y={y} at={at} />
                  )
                ) : null}
                {mark ? (
                  <div className="pointer-events-none absolute inset-x-0 border-t border-dashed border-ink/40" style={{ top: y(mark) }}>
                    <span className="absolute bottom-1 left-1 text-[10px] leading-none text-muted">Summarizes here</span>
                  </div>
                ) : null}
              </div>
              <div className="mt-2 flex justify-between text-[11px] text-muted">
                <span>{first ? `Start · ${first}` : "Start"}</span>
                <span>Now</span>
              </div>
            </div>
          </div>
        </div>
        <dl className="grid grid-cols-1 gap-y-1.5 border-t border-ink/[0.06] px-4 py-3 @min-[20rem]:grid-cols-3 @min-[20rem]:gap-3">
          <Fact label="Steps" value={steps.length.toLocaleString("en-US")} />
          <Fact label="Avg. per step" value={growth.average > 0 ? `+${formatTokenCount(growth.average)}` : "—"} title="Average tokens added per step" />
          <Fact
            label="Biggest jump"
            value={growth.biggest ? `+${formatTokenCount(growth.biggest.change)}` : "—"}
            title={growth.biggest ? `At step ${growth.biggest.index}` : undefined}
          />
        </dl>
      </div>
      {panel.compacted && growth.drops > 0 ? (
        <p className="mt-2 px-0.5 text-[11px] leading-4 text-muted/80">A sudden drop is usually where older messages were summarized.</p>
      ) : null}
    </Section>
  );
}

function describe(
  mode: Mode,
  at: number | null,
  steps: ContextStep[],
  bars: GrowthBar[],
  growth: ContextGrowth,
  compacted: boolean,
): { value: string; detail: string } {
  const last = steps[steps.length - 1];
  if (at == null) {
    if (mode === "size") {
      return { value: `${tokensLabel(last.total)} now`, detail: `Started at ${tokensLabel(steps[0].total)}` };
    }
    const grouped = bars.length < steps.length;
    return {
      value: growth.average > 0 ? `+${tokensLabel(growth.average)} per step` : "No growth yet",
      detail: grouped ? "On average. Each bar covers a few steps." : "On average. Each bar is one step.",
    };
  }
  if (mode === "size") {
    const step = steps[at];
    const change = at === 0 ? "first step" : step.dropped && compacted ? `${changeLabel(step.change)}, likely summarized` : changeLabel(step.change);
    return { value: tokensLabel(step.total), detail: [`Step ${step.index}`, change, when(step.at)].filter(Boolean).join(" · ") };
  }
  const bar = bars[at];
  const from = steps[bar.from];
  const to = steps[bar.to];
  const label = bar.from === bar.to ? `Step ${from.index}` : `Steps ${from.index}–${to.index}`;
  return {
    value: bar.added > 0 ? `+${tokensLabel(bar.added)}` : "Nothing added",
    detail: [label, when(to.at)].filter(Boolean).join(" · "),
  };
}

function SizeChart({ steps, width, y, at }: { steps: ContextStep[]; width: number; y: (value: number) => number; at: number | null }) {
  const id = useId().replace(/[^\w-]/g, "");
  const x = (index: number) => (index / Math.max(1, steps.length - 1)) * width;
  const line = steps.map((step, index) => `${index ? "L" : "M"}${x(index).toFixed(1)},${y(step.total).toFixed(1)}`).join("");
  const dot = at ?? steps.length - 1;
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0 overflow-visible text-accent" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.3" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0.03" />
        </linearGradient>
      </defs>
      <path d={`${line}L${width},${HEIGHT}L0,${HEIGHT}Z`} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />
      {at != null ? <line x1={x(at)} x2={x(at)} y1={TOP} y2={HEIGHT} className="stroke-ink/25" /> : null}
      <circle cx={x(dot)} cy={y(steps[dot].total)} r="3.5" fill="currentColor" className="stroke-canvas" strokeWidth="2" />
    </svg>
  );
}

function AddedChart({ bars, width, y, at }: { bars: GrowthBar[]; width: number; y: (value: number) => number; at: number | null }) {
  const slot = width / Math.max(1, bars.length);
  const bar = Math.max(1, Math.min(18, slot * 0.7));
  return (
    <svg width={width} height={HEIGHT} className="absolute inset-0 text-accent" aria-hidden>
      {bars.map((item, index) => {
        const height = item.added > 0 ? Math.max(2, HEIGHT - y(item.added)) : 0;
        return (
          <rect
            key={item.from}
            x={slot * index + (slot - bar) / 2}
            y={HEIGHT - height}
            width={bar}
            height={height}
            rx={Math.min(2, bar / 2)}
            fill="currentColor"
            opacity={at == null ? 0.8 : at === index ? 1 : 0.35}
          />
        );
      })}
    </svg>
  );
}

function Fact({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2 @min-[20rem]:block" title={title}>
      <dt className="truncate text-[11px] text-muted">{label}</dt>
      <dd className="truncate text-[13px] text-ink tabular-nums @min-[20rem]:mt-0.5">{value}</dd>
    </div>
  );
}
