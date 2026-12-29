import type { ProviderProfile } from "./types.ts";

/** Any Anthropic chat id, including a dated snapshot. */
export function isClaudeModel(modelId: string): boolean {
  const id = modelId.trim();
  const rest = id.startsWith("claude-") ? id.slice("claude-".length) : "";
  return rest.length > 0 && /^[a-z0-9.-]+$/i.test(rest);
}

/** Families whose catalog window is 1M. Anything else Claude stays at 200k. */
const CLAUDE_MILLION: readonly string[] = [
  "claude-fable-5",
  "claude-opus-5",
  "claude-sonnet-5",
  "claude-haiku-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
];

/** Window used when a pulled row did not include one. Dated ids follow their family. */
export function claudeContextWindow(modelId: string): number {
  const id = modelId.trim().toLowerCase();
  return CLAUDE_MILLION.some((prefix) => id.startsWith(prefix)) ? 1_000_000 : 200_000;
}

export const anthropicProfile: ProviderProfile = {
  id: "anthropic",
  owns: isClaudeModel,
  planMode: false,
  agentName: "Claude",
  symbol: "logo.claude",
  contextFallback: 200_000,
};
