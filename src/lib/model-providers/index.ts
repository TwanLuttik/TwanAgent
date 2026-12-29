import { anthropicProfile, claudeContextWindow, isClaudeModel } from "./anthropic.ts";
import { deepseekProfile } from "./deepseek.ts";
import { isMinimaxModel, minimaxProfile } from "./minimax.ts";
import { openaiProfile } from "./openai.ts";
import type { ProviderId, ProviderProfile } from "./types.ts";
import { xaiProfile } from "./xai.ts";

export type { ProviderId, ProviderProfile } from "./types.ts";
export { isClaudeModel } from "./anthropic.ts";
export { isDeepseekModel } from "./deepseek.ts";
export { isMinimaxModel } from "./minimax.ts";
export { isOpenAiModel } from "./openai.ts";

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

export function providerProfile(modelId: string): ProviderProfile {
  const id = modelId.trim();
  return PROFILES.find((profile) => profile.owns(id)) ?? xaiProfile;
}

export function providerFor(modelId: string): ProviderId {
  return providerProfile(modelId).id;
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

export function contextWindowForProvider(modelId: string, windowFromCatalog?: number | null): number | null {
  if (windowFromCatalog && windowFromCatalog > 0) return windowFromCatalog;
  if (isClaudeModel(modelId)) return claudeContextWindow(modelId);
  // M2 is the small MiniMax window. M3 and M4 are 1M, which is the profile fallback.
  if (isMinimaxModel(modelId) && modelId.trim().slice("MiniMax-".length).startsWith("M2")) return 204_800;
  return providerProfile(modelId).contextFallback;
}

/** Name used in the system prompt. Empty when the id is not a known provider family. */
export function agentNameFor(modelId: string): string {
  const id = modelId.trim();
  if (!id) return "";
  const profile = providerProfile(id);
  if (profile.id === "xai" && !id.toLowerCase().startsWith("grok")) return "";
  return profile.agentName;
}

/** One sentence that tells the model who it is for this chat. */
export function agentIdentityLine(modelId?: string | null): string {
  const id = (modelId ?? "").trim();
  const name = agentNameFor(id);
  if (name && id) return `You are ${name} (${id}), a coding agent in TwanAgent.`;
  if (name) return `You are ${name}, a coding agent in TwanAgent.`;
  return "You are a coding agent in TwanAgent.";
}
