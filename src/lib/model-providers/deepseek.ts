import type { ProviderProfile } from "./types.ts";

/** Catalog ids and any other `deepseek-` id. `deepseek-` alone stays on xAI. */
export function isDeepseekModel(modelId: string): boolean {
  const id = modelId.trim();
  const rest = id.startsWith("deepseek-") ? id.slice("deepseek-".length) : "";
  return rest.length > 0 && /^[A-Za-z0-9._-]+$/.test(rest);
}

export const deepseekProfile: ProviderProfile = {
  id: "deepseek",
  owns: isDeepseekModel,
  planMode: false,
  agentName: "DeepSeek",
  symbol: "logo.deepseek",
  contextFallback: 1_048_576,
};
