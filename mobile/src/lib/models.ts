// What the model picker shows. The host resolves and checks every change;
// this mirrors `mobile/models.rs` so a tap shows its result at once.
import type { Effort, ModelChange, ModelGroup, ModelOption, ModelSettings } from "../protocol/types.ts";

const LABELS: Record<string, string> = { none: "None", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

export const effortLabel = (id: string) => LABELS[id] ?? id;

/** Lowest first, so the control reads left to right. Unknown levels keep their order. */
export function orderedEfforts(efforts: Effort[]): Effort[] {
  if (!efforts.every((e) => RANK.includes(e.id))) return efforts;
  return [...efforts].sort((a, b) => RANK.indexOf(a.id) - RANK.indexOf(b.id));
}

export function windowLabel(tokens: number | null): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function findModel(groups: ModelGroup[] | undefined, id: string): { group: ModelGroup; model: ModelOption } | undefined {
  for (const group of groups ?? []) {
    const model = group.models.find((m) => m.id === id);
    if (model) return { group, model };
  }
  return undefined;
}

const grok5 = (id: string) => /^grok-5-beta(-|$)/i.test(id.trim());

function nearest(id: string, effort: string) {
  if (!grok5(id)) return "";
  return effort === "xhigh" ? "max" : effort === "none" || effort === "minimal" ? "low" : "";
}

export function effortFor(m: ModelOption, wanted: string): string {
  const offers = (e: string) => !!e && m.efforts.some((x) => x.id === e);
  return [wanted.trim(), nearest(m.id, wanted.trim())].find(offers) ?? m.default_effort;
}

export function windowFor(m: ModelOption, wanted: number | null): number | null {
  return wanted && m.context_windows.includes(wanted) ? wanted : m.context_window;
}

/** The settings a change is expected to produce. */
export function preview(groups: ModelGroup[] | undefined, now: ModelSettings, change: ModelChange): ModelSettings {
  const hit = findModel(groups, change.model);
  if (!hit) return now;
  return {
    model: hit.model.id,
    provider: hit.group.id,
    effort: change.effort ?? effortFor(hit.model, now.effort),
    context_window: change.context_window ?? windowFor(hit.model, now.context_window),
  };
}

export type ModelSummary = { name: string; effort: string; provider: string; problem: string };

export function summarize(groups: ModelGroup[] | undefined, now: ModelSettings): ModelSummary {
  if (!now.model) return { name: "Choose model", effort: "", provider: "", problem: "" };
  const hit = findModel(groups, now.model);
  if (!hit) return { name: now.model, effort: effortLabel(now.effort), provider: now.provider, problem: groups ? `${now.model} is no longer offered. Choose another model.` : "" };
  const effort = effortFor(hit.model, now.effort);
  return {
    name: hit.model.name,
    effort: hit.model.efforts.find((e) => e.id === effort)?.label ?? "",
    provider: hit.group.id,
    problem: hit.group.available ? "" : `${hit.group.label} isn't connected. Set it up on your desktop or choose another model.`,
  };
}
