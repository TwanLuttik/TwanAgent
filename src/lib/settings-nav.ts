export function visibleSettingsTabs<T extends { label: string; hint: string; group: string }>(
  tabs: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...tabs];
  return tabs.filter((tab) => {
    const haystack = `${tab.label} ${tab.hint} ${tab.group}`.toLowerCase();
    return haystack.includes(needle);
  });
}
