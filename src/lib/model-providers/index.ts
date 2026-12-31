import { anthropicProfile, claudeContextWindow } from "./anthropic.ts";
import { customModel, type CustomModel } from "./custom.ts";
import { deepseekProfile } from "./deepseek.ts";
import { minimaxProfile } from "./minimax.ts";
import { openaiProfile } from "./openai.ts";
import type { ProviderId, ProviderProfile } from "./types.ts";
import { xaiProfile } from "./xai.ts";

export type { ProviderId, ProviderProfile } from "./types.ts";
export { defaultEffortFor, isGrok5Beta, nearestEffortFor } from "./xai.ts";
export { customModel, customModelsFor, parseContextWindow, setCustomModels, type CustomModel } from "./custom.ts";

export const isClaudeModel = (modelId: string) => providerFor(modelId) === "anthropic";
export const isDeepseekModel = (modelId: string) => providerFor(modelId) === "deepseek";
export const isMinimaxModel = (modelId: string) => providerFor(modelId) === "minimax";
export const isOpenAiModel = (modelId: string) => providerFor(modelId) === "openai";

/** One provider's sign-in row on the runtime snapshot. */
export type ProviderReadyRow = {
  id: string;
  ready: boolean;
  hint?: string;
};

/** Specific providers first. xAI is the fallback and must stay last. */
const PROFILES: ProviderProfile[] = [
  minimaxProfile,
  anthropicProfile,
  openaiProfile,
  deepseekProfile,
  xaiProfile,
];

/** The saved route for a custom id. A known prefix wins, as it does in Rust. */
function customRoute(id: string, byPrefix: ProviderProfile): CustomModel | undefined {
  const row = customModel(id);
  return row && (byPrefix === xaiProfile || byPrefix.id === row.provider) ? row : undefined;
}

function prefixProfile(id: string): ProviderProfile {
  return PROFILES.find((profile) => profile.owns(id)) ?? xaiProfile;
}

export function providerProfile(modelId: string): ProviderProfile {
  const id = modelId.trim();
  const byPrefix = prefixProfile(id);
  const route = customRoute(id, byPrefix);
  return (route && PROFILES.find((profile) => profile.id === route.provider)) || byPrefix;
}

export function providerFor(modelId: string): ProviderId {
  return providerProfile(modelId).id;
}

/** Like `providerFor`, but null for an unknown id that only falls back to xAI. */
export function knownProviderFor(modelId: string): ProviderId | null {
  const id = modelId.trim();
  const provider = providerFor(id);
  return provider === "xai" && !customModel(id) && !id.toLowerCase().startsWith("grok") ? null : provider;
}

/**
 * Whether the selected model's provider can send.
 * Grok, Claude, MiniMax, OpenAI, and DeepSeek each have their own row. A missing row falls back
 * to the Grok flag so an older snapshot still blocks an unsigned Grok chat.
 * MiniMax, OpenAI, and DeepSeek do not need the Grok CLI or an xAI key.
 */
export function providerReadyFor(
  modelId: string,
  providers: readonly ProviderReadyRow[] | null | undefined,
  grokReady = false,
): { ready: boolean; hint: string } {
  const profile = providerProfile(modelId);
  const row = providers?.find((item) => item.id === profile.id);
  if (row) {
    return { ready: row.ready, hint: row.hint?.trim() || "" };
  }
  if (profile.id === "xai") {
    return { ready: grokReady, hint: "" };
  }
  // The probe has not returned provider rows yet. Don't treat that as signed out.
  return { ready: true, hint: "" };
}

/** The empty composer's text while the provider cannot send. */
export function providerSetupPrompt(modelId: string, goal: "start" | "continue"): string {
  return `Sign in to ${providerProfile(modelId).agentName} to ${goal}`;
}

/** Whether a later probe found a provider signed in or out. */
export function providerReadinessChanged(
  before: readonly ProviderReadyRow[] | null | undefined,
  after: readonly ProviderReadyRow[] | null | undefined,
): boolean {
  const was = before ?? [];
  const now = after ?? [];
  return was.length !== now.length || now.some((row) => was.find((item) => item.id === row.id)?.ready !== row.ready);
}

export function contextWindowForProvider(modelId: string, windowFromCatalog?: number | null): number | null {
  if (windowFromCatalog && windowFromCatalog > 0) return windowFromCatalog;
  const id = modelId.trim();
  const saved = customRoute(id, prefixProfile(id))?.context_window;
  if (saved && saved > 0) return saved;
  if (isClaudeModel(modelId)) return claudeContextWindow(modelId);
  // M2 is the small MiniMax window. M3 and M4 are 1M, which is the profile fallback.
  if (isMinimaxModel(modelId) && modelId.trim().slice("MiniMax-".length).startsWith("M2")) return 204_800;
  return providerProfile(modelId).contextFallback;
}

/** Name used in the system prompt. Empty when the id is not a known provider family. */
export function agentNameFor(modelId: string): string {
  const id = modelId.trim();
  if (!id) return "";
  return knownProviderFor(id) ? providerProfile(id).agentName : "";
}

/** One sentence that tells the model who it is for this chat. */
export function agentIdentityLine(modelId?: string | null): string {
  const id = (modelId ?? "").trim();
  const name = agentNameFor(id);
  if (name && id) return `You are ${name} (${id}), a coding agent in TwanAgent.`;
  if (name) return `You are ${name}, a coding agent in TwanAgent.`;
  return "You are a coding agent in TwanAgent.";
}
