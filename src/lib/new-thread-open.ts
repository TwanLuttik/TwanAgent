let open = false;
const listeners = new Set<() => void>();

export function newThreadOpen(): boolean {
  return open;
}

export function subscribeNewThread(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** The new-thread card is open. The chat on screen stays where it is. */
export function setNewThreadOpen(next: boolean) {
  if (open === next) return;
  open = next;
  for (const listener of listeners) listener();
}
