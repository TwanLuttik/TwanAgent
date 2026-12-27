export type NewThreadKind = "chat" | "captain";

let open = false;
let kind: NewThreadKind = "chat";
const listeners = new Set<() => void>();

export function newThreadOpen(): boolean {
  return open;
}

export function newThreadKind(): NewThreadKind {
  return kind;
}

/** Read the kind for the chat about to be created, then forget it. */
export function takeNewThreadKind(): NewThreadKind {
  const current = kind;
  kind = "chat";
  return current;
}

export function subscribeNewThread(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/**
 * The new-thread card is open. The chat on screen stays where it is.
 * Pass "keep" when sending, so closing the card does not forget a captain.
 */
export function setNewThreadOpen(next: boolean, threadKind: NewThreadKind | "keep" = "chat") {
  const nextKind: NewThreadKind = next
    ? threadKind === "keep"
      ? kind
      : threadKind
    : threadKind === "keep"
      ? kind
      : "chat";
  if (open === next && kind === nextKind) return;
  kind = nextKind;
  open = next;
  for (const listener of listeners) listener();
}
