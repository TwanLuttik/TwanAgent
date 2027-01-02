import { currentModelId } from "./prefs.ts";
import { providerFor } from "./provider.ts";
import { composerSettingsForChat, type ComposerModel } from "./turn.ts";

const DEFAULT_KEY = "twanagent.captain-model";

export type CaptainModel = ComposerModel & { name?: string; provider?: string };

/** The model settings stored on a captain's conversation. */
export type CaptainModelChoice = { model: string; effort: string; context_window: number | null };

/** The model every new captain starts with. Empty follows the model last picked in a chat. */
export function loadCaptainDefaultModel(): string {
  try {
    return currentModelId(localStorage.getItem(DEFAULT_KEY) ?? "");
  } catch {
    return "";
  }
}

export function saveCaptainDefaultModel(id: string): void {
  const model = id.trim();
  if (model) localStorage.setItem(DEFAULT_KEY, model);
  else localStorage.removeItem(DEFAULT_KEY);
}

/** Models a project can run. `providers` lists the keys on its server; null is a local project. */
export function captainModels<T extends CaptainModel>(models: readonly T[], providers: readonly string[] | null): T[] {
  if (!providers?.length) return [...models];
  const usable = models.filter((row) => providers.includes(row.provider || providerFor(row.id)));
  return usable.length ? usable : [...models];
}

/** First of `wanted` that is offered, else the first model. */
export function pickCaptainModel(models: readonly { id: string }[], ...wanted: (string | null | undefined)[]): string {
  const ids = wanted.map((id) => currentModelId(id ?? "")).filter(Boolean);
  if (!models.length) return ids[0] ?? "";
  return ids.find((id) => models.some((row) => row.id === id)) ?? models[0].id;
}

/** `model` with a thinking level and context size it offers. */
export function captainModelChoice(
  model: string,
  models: readonly ComposerModel[],
  from: { effort?: string | null; context_window?: number | null },
): CaptainModelChoice {
  const known = models.find((row) => row.id === model);
  if (!known) return { model, effort: "", context_window: null };
  const next = composerSettingsForChat(
    { model, effort: from.effort, contextWindow: from.context_window || null },
    [known],
    { model, effort: "", contextWindow: 0, permission: "" },
  );
  return { model, effort: next.effort, context_window: next.contextWindow > 0 ? next.contextWindow : null };
}

/** The model a captain runs on. Mirrors `current_model` in `captain_runtime/choice.rs`. */
export function captainModelOf(row: { settings?: { model?: string }; last_model?: string } | null | undefined, stored?: string | null): string {
  return currentModelId(row?.settings?.model?.trim() || stored?.trim() || row?.last_model?.trim() || "");
}

export function captainModelOptions(models: readonly CaptainModel[], keep = ""): { value: string; label: string }[] {
  const options = models.filter((row) => row.id).map((row) => ({ value: row.id, label: row.name?.trim() || row.id }));
  if (keep && !options.some((row) => row.value === keep)) options.push({ value: keep, label: keep });
  return options;
}

type LastModel = { id: string; remote?: boolean; last_model?: string; last_effort?: string };

/**
 * Server captains whose model changed since the last poll. Servers send no
 * event when a phone changes it. `seen` is updated in place.
 */
export function movedRemoteModels(seen: Map<string, string>, captains: readonly LastModel[]): string[] {
  const moved: string[] = [];
  for (const row of captains) {
    if (!row.remote || !row.last_model) continue;
    const now = `${row.last_model}\n${row.last_effort ?? ""}`;
    const was = seen.get(row.id);
    seen.set(row.id, now);
    if (was !== undefined && was !== now) moved.push(row.id);
  }
  return moved;
}
