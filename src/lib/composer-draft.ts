import { useSyncExternalStore } from "react";
import { setDraftForChat } from "./turn";

/**
 * Composer text. Keystrokes update this store instead of MainView state, so the
 * chat column, sidebar, and file tree do not render per character. React state
 * is still the copy that gets saved with a chat. `ahead` means a keystroke
 * landed after that copy, and a later render must not roll it back.
 */
let record: Record<string, string> = {};
let ahead = false;
const listeners = new Map<string, Set<() => void>>();

function emit(chatId: string): void {
  const set = listeners.get(chatId);
  if (set) for (const cb of set) cb();
}

export function composerDraftRecord(): Record<string, string> {
  return record;
}

/** Pull React state in until someone types. After that, the store wins. */
export function ensureComposerDrafts(state: Record<string, string>): Record<string, string> {
  if (!ahead) record = state;
  return record;
}

export function publishComposerDraft(chatId: string, value: string): Record<string, string> {
  const next = setDraftForChat(record, chatId, value);
  if (next === record) return record;
  record = next;
  ahead = true;
  emit(chatId);
  return record;
}

export function peekComposerDraft(chatId: string): string | undefined {
  return record[chatId];
}

/** A project switch drops every composer at once. */
export function resetComposerDrafts(): void {
  const ids = new Set([...Object.keys(record), ...listeners.keys()]);
  record = {};
  ahead = false;
  for (const id of ids) emit(id);
}

export function subscribeComposerDraft(chatId: string, cb: () => void): () => void {
  let set = listeners.get(chatId);
  if (!set) {
    set = new Set();
    listeners.set(chatId, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) listeners.delete(chatId);
  };
}

export function useComposerDraft(chatId: string, fallback: string): string {
  const live = useSyncExternalStore(
    (cb) => subscribeComposerDraft(chatId, cb),
    () => peekComposerDraft(chatId),
    () => undefined,
  );
  return live ?? fallback;
}
