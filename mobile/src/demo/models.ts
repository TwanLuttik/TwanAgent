import { findModel, preview } from "../lib/models.ts";
import { RpcError } from "../protocol/connection.ts";
import type { ModelChange, ModelGroup, ModelOption, ModelSettings } from "../protocol/types.ts";

const LABELS: Record<string, string> = { none: "None", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
const ALL = ["low", "medium", "high", "xhigh", "max"];
const GROK = ["xhigh", "high", "medium", "low"];

const m = (id: string, name: string, efforts: string[], window: number, windows: number[] = []): ModelOption => ({
  id,
  name,
  efforts: efforts.map((e) => ({ id: e, label: LABELS[e] })),
  default_effort: "high",
  context_window: window,
  context_windows: windows,
});

export const DEMO_MODELS: ModelGroup[] = [
  { id: "xai", label: "Grok", available: true, models: [m("grok-4.7", "Grok 4.7", GROK, 256_000, [256_000, 500_000]), m("grok-4.6", "Grok 4.6", GROK, 256_000, [256_000, 500_000]), m("grok-4.5", "Grok 4.5", GROK.slice(1), 256_000, [256_000, 500_000])] },
  { id: "anthropic", label: "Claude", available: true, models: [m("claude-opus-5-5", "Claude Opus 5.5", ALL, 1_000_000), m("claude-sonnet-5-5", "Claude Sonnet 5.5", ALL, 1_000_000), m("claude-haiku-4-5", "Claude Haiku 4.5", ALL.slice(0, 3), 200_000)] },
  { id: "minimax", label: "MiniMax", available: true, models: [m("MiniMax-M4", "MiniMax M4", ALL, 1_000_000), m("MiniMax-M3", "MiniMax M3", ALL, 1_000_000, [512_000, 1_000_000])] },
  { id: "openai", label: "OpenAI", available: true, models: [m("gpt-6.1-sol", "GPT-6.1 Sol", ALL, 922_000), m("gpt-6-luna", "GPT-6 Luna", ["none", ...ALL], 922_000)] },
  { id: "deepseek", label: "DeepSeek", available: false, models: [m("deepseek-flash", "DeepSeek Flash", ["none", "low", "high", "max"], 1_048_576)] },
];

export const DEMO_MODEL: ModelSettings = { model: "grok-4.7", effort: "high", context_window: 256_000, provider: "xai" };

export function demoChange(now: ModelSettings, change: ModelChange): ModelSettings {
  const hit = findModel(DEMO_MODELS, change.model);
  if (!hit) throw new RpcError("not_found", "That model is no longer available.");
  if (!hit.group.available) throw new RpcError("unavailable", `${hit.group.label} isn't connected. Set it up on your desktop.`);
  if (change.effort && !hit.model.efforts.some((e) => e.id === change.effort)) throw new RpcError("invalid", "This model doesn't offer that thinking level.");
  return preview(DEMO_MODELS, now, change);
}
