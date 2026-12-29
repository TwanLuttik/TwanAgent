export const FAVORITES_SECTION = "favorites";

export type MenuModel = { id: string; name: string };

export type ModelSection<T extends MenuModel> = { key: string; label: string; models: T[] };

/** Favorites first, then one section per provider. Favorites stay in their provider section too. */
export function modelSections<T extends MenuModel>(
  models: readonly T[],
  favorites: readonly string[],
  query: string,
  providerOf: (model: T) => { key: string; label: string },
): ModelSection<T>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (model: T) => {
    const text = `${model.name} ${model.id} ${providerOf(model).label}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const byId = new Map(models.map((model) => [model.id, model]));
  const pinned = [...new Set(favorites)].map((id) => byId.get(id)).filter((model): model is T => Boolean(model) && matches(model!));
  const pinnedIds = new Set(pinned.map((model) => model.id));
  const sections: ModelSection<T>[] = pinned.length ? [{ key: FAVORITES_SECTION, label: "Favorites", models: pinned }] : [];
  const groups = new Map<string, ModelSection<T>>();
  for (const model of models) {
    // While searching, each result shows once.
    if (!matches(model) || (words.length && pinnedIds.has(model.id))) continue;
    const { key, label } = providerOf(model);
    let group = groups.get(key);
    if (!group) {
      group = { key, label, models: [] };
      groups.set(key, group);
      sections.push(group);
    }
    group.models.push(model);
  }
  return sections;
}

export function rowKey(section: string, id: string): string {
  return `${section}\n${id}`;
}

/** Next row for the arrow keys, wrapping at both ends. */
export function stepRow(keys: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (!keys.length) return null;
  const at = current ? keys.indexOf(current) : -1;
  if (at < 0) return keys[step > 0 ? 0 : keys.length - 1];
  return keys[(at + step + keys.length) % keys.length];
}
