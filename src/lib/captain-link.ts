import type { Feed } from "./captain-timeline.ts";
import type { ChatMessage } from "./chat-types.ts";
import { chatScrollerFor } from "./chat-scroller.ts";

/** What the captain chat on screen lends its team pane. */
export type CaptainLink = { messages: ChatMessage[]; feed: Feed; running: boolean; root: () => HTMLElement | null };

const links = new Map<string, CaptainLink>();
const listeners = new Set<() => void>();

export function linkCaptain(id: string, link: CaptainLink): () => void {
  links.set(id, link);
  for (const l of listeners) l();
  return () => {
    if (links.get(id) !== link) return;
    links.delete(id);
    // A newer link usually replaces this one in the same commit.
    queueMicrotask(() => {
      if (!links.has(id)) for (const l of listeners) l();
    });
  };
}

export const captainLink = (id: string): CaptainLink | null => links.get(id) ?? null;

export function subscribeCaptainLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const calmMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Scrolls the chat to one of its rows. False when that row isn't on the page. */
export function revealInChat(id: string, key: string): boolean {
  const root = links.get(id)?.root();
  if (!root || !key) return false;
  const row = root.querySelector<HTMLElement>(`[data-feed="${CSS.escape(key)}"]`);
  const scroller = root.closest<HTMLElement>(".chat-scroll");
  if (!row || !scroller) return false;
  const calm = calmMotion();
  const control = chatScrollerFor(scroller);
  if (control) control.reveal(row, 96);
  else row.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "center" });
  if (!calm) row.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 800, easing: "ease-out" });
  return true;
}
