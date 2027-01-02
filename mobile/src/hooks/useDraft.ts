import { useCallback, useSyncExternalStore } from "react";

// Unsent text per captain. It outlives screens, but stays in memory only.
const drafts = new Map<string, string>();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

export const draftOf = (id: string) => drafts.get(id) ?? "";

export function setDraft(id: string, text: string) {
  if (draftOf(id) === text) return;
  if (text) drafts.set(id, text);
  else drafts.delete(id);
  subs.forEach((f) => f());
}

/** Adds text after whatever is already drafted. */
export function addToDraft(id: string, text: string) {
  const now = draftOf(id).trimEnd();
  setDraft(id, now ? `${now}\n\n${text}` : text);
}

export function clearDrafts() {
  drafts.clear();
  subs.forEach((f) => f());
}

export function useDraft(id: string): [string, (t: string) => void] {
  const text = useSyncExternalStore(subscribe, () => draftOf(id));
  const set = useCallback((t: string) => setDraft(id, t), [id]);
  return [text, set];
}
