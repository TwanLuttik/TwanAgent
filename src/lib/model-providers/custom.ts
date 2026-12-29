import type { ProviderId } from "./types.ts";

/** A model the user added to a provider in Settings. */
export type CustomModel = {
  id: string;
  provider: ProviderId;
  /** Display name. Empty shows the id. */
  name: string;
  context_window: number | null;
  /** Hidden from the picker and Settings. Kept here so old chats still find their provider. */
  removed: boolean;
};

let routes = new Map<string, CustomModel>();

export function setCustomModels(rows: readonly CustomModel[]): void {
  routes = new Map(rows.map((row) => [row.id.trim(), row]));
}

export function customModel(modelId: string): CustomModel | undefined {
  return routes.size ? routes.get(modelId.trim()) : undefined;
}

export function customModelsFor(provider: ProviderId): CustomModel[] {
  return [...routes.values()].filter((row) => row.provider === provider && !row.removed);
}

/** `200000`, `200,000`, `200k`, or `1.5m`. Null when blank, NaN when it can't be read. */
export function parseContextWindow(text: string): number | null {
  const clean = text.trim().toLowerCase().replace(/[,_\s]/g, "");
  if (!clean) return null;
  const match = clean.match(/^(\d+(?:\.\d+)?)([km]?)$/);
  if (!match) return Number.NaN;
  const scale = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  return Math.round(Number(match[1]) * scale);
}
