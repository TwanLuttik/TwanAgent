import { providerProfile } from "./provider.ts";
import { formatModelName } from "./usage.ts";

/**
 * Oldest provider first, one model id per provider.
 * A later id for the same provider replaces the earlier one and moves to the end.
 */
function collapseUsedModels(used: readonly string[] | null | undefined): string[] {
  const order: string[] = [];
  const modelByProvider = new Map<string, string>();
  for (const raw of used ?? []) {
    const id = raw.trim();
    if (!id) continue;
    const provider = providerProfile(id).id;
    const at = order.indexOf(provider);
    if (at >= 0) order.splice(at, 1);
    order.push(provider);
    modelByProvider.set(provider, id);
  }
  return order.map((provider) => modelByProvider.get(provider) ?? "");
}

/**
 * Model shown on the sidebar mark.
 * The list is the model a prompt was sent with. The composer model is only a fallback
 * for a chat that has not sent one and has not switched yet.
 */
export function logoModel(
  currentModel: string | null | undefined,
  used: readonly string[] | null | undefined,
): string {
  const series = collapseUsedModels(used);
  return series[series.length - 1] || (currentModel ?? "").trim();
}

/**
 * Keep the sidebar on the model already shown when the composer changes.
 * Returns null when the chat already has a list, so a later pick does not move it.
 * The new model is recorded later, when a prompt is sent.
 */
export function holdSidebarModel(
  used: readonly string[] | null | undefined,
  previousModel: string | null | undefined,
): string[] | null {
  if (collapseUsedModels(used).length) return null;
  const previous = (previousModel ?? "").trim();
  return previous ? [previous] : null;
}

/**
 * List to store when the composer changes, or null when the sidebar mark already
 * stays put. The mark is the model a prompt was sent with, not the chip.
 */
export function pinSidebarModel(
  used: readonly string[] | null | undefined,
  rowModel: string | null | undefined,
  nextModel: string | null | undefined,
): string[] | null {
  const next = (nextModel ?? "").trim();
  const shown = logoModel(rowModel, used);
  if (!next || !shown || shown === next) return null;
  const series = collapseUsedModels(used);
  if (series[series.length - 1] === shown) return null;
  return [shown];
}

type ReplyModelRow = {
  role?: string | null;
  model?: string | null;
  error?: boolean | null;
};

/**
 * Providers that have replied, oldest first, one model id per provider.
 * A composer pick is not a reply, and an error row is not one either.
 */
export function replyModelsUsed(messages: readonly ReplyModelRow[] | null | undefined): string[] {
  const ids: string[] = [];
  for (const message of messages ?? []) {
    if (message.role !== "assistant" || message.error) continue;
    const id = (message.model ?? "").trim();
    if (id) ids.push(id);
  }
  return collapseUsedModels(ids);
}

/**
 * Providers this chat has used, oldest first.
 * The last entry is the provider shown in front. A blank next model only cleans the list.
 */
export function rememberUsedModels(
  used: readonly string[] | null | undefined,
  nextModel: string | null | undefined,
): string[] {
  const next = (nextModel ?? "").trim();
  const base = collapseUsedModels(used);
  if (!next) return base;
  return collapseUsedModels([...base, next]);
}

/**
 * The provider that replied immediately before the current one.
 * An empty current model has no stack. The current provider is never behind itself.
 */
export function providersBehind(
  currentModel: string | null | undefined,
  used: readonly string[] | null | undefined,
): string[] {
  const current = (currentModel ?? "").trim();
  if (!current) return [];
  const currentProvider = providerProfile(current).id;
  return collapseUsedModels(used)
    .filter((model) => providerProfile(model).id !== currentProvider)
    .reverse()
    .slice(0, 1);
}

/** Current model name, then the provider names behind it, closest first. */
export function providerStackTip(currentModel: string | null | undefined, behind: readonly string[]): string {
  const name = formatModelName((currentModel ?? "").trim());
  if (behind.length === 0) return name;
  const providers = behind.map((model) => providerProfile(model).agentName);
  return `${name} · ${providers.join(", ")}`;
}
