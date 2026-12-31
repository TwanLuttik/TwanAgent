import type { ProviderProfile } from "./types.ts";

export const xaiProfile: ProviderProfile = {
  id: "xai",
  owns: () => false,
  planMode: true,
  agentName: "Grok",
  symbol: "logo.grok",
  contextFallback: null,
};

/** `grok-5-beta`, or a suffixed id of it. Matches `is_grok_5_beta` in Rust. */
export function isGrok5Beta(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return id === "grok-5-beta" || id.startsWith("grok-5-beta-");
}

/** The level this model uses when none was chosen. Empty when the app's default applies. */
export function defaultEffortFor(modelId: string): string {
  return isGrok5Beta(modelId) ? "medium" : "";
}

/** This model's stand-in for a level carried over from another model. Empty when there is none. */
export function nearestEffortFor(modelId: string, effort: string): string {
  if (!isGrok5Beta(modelId)) return "";
  if (effort === "xhigh") return "max";
  return effort === "none" || effort === "minimal" ? "low" : "";
}
