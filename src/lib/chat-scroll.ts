export const CHAT_NEAR_BOTTOM_PX = 64;
export const CHAT_BOTTOM_PAD_FALLBACK = 160;
const CHAT_COMPOSER_GAP_PX = 24;

export function chatBottomPadding(composerHeight: number, gap = CHAT_COMPOSER_GAP_PX): number {
  if (!Number.isFinite(composerHeight) || composerHeight <= 0) return CHAT_BOTTOM_PAD_FALLBACK;
  return Math.ceil(composerHeight + gap);
}

export function chatScrollMax(el: { scrollHeight: number; clientHeight?: number }): number {
  const view = el.clientHeight ?? 0;
  return Math.max(0, el.scrollHeight - view);
}

export function isNearBottom(el: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}, threshold = CHAT_NEAR_BOTTOM_PX): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

/**
 * Stick-to-bottom after the reader scrolled.
 * Moving up releases immediately, including inside the near-bottom band.
 */
export function stickAfterUserScroll(previousTop: number, nextTop: number, nearBottom: boolean): boolean {
  if (nextTop < previousTop - 1) return false;
  return nearBottom;
}

/**
 * The place being read, tied to a turn instead of a pixel offset.
 * Turns off screen only have guessed heights, and a remounted transcript mounts
 * a different set of them, so the same offset lands somewhere else.
 */
export type ChatAnchor = {
  /** Turns after the anchored one. */
  fromEnd: number;
  /** Start of that turn's prompt. Empty when the turn has none mounted. */
  prompt: string;
  /** Row inside that turn, from its start. From its end when the turn has no prompt. -1 is the turn itself. */
  row: number;
  /** Pixels from the top of that row to the top of the viewport. */
  offset: number;
  /** How many rows were mounted, so the same turn mounts again. */
  limit: number;
};

type StoredChatScroll = { top: number; nearBottom: boolean; anchor: ChatAnchor | null };

const scrollByChat = new Map<string, StoredChatScroll>();
const forgetListeners = new Set<(id: string) => void>();

/** Remember where this conversation was scrolled so another pane can take the screen. */
export function rememberChatScroll(id: string, scrollTop: number, nearBottom = false, anchor: ChatAnchor | null = null) {
  if (!id || !Number.isFinite(scrollTop)) return;
  scrollByChat.set(id, { top: Math.max(0, scrollTop), nearBottom, anchor: nearBottom ? null : anchor });
}

export function chatAnchorFor(id: string): ChatAnchor | null {
  return scrollByChat.get(id)?.anchor ?? null;
}

/** A scroller still showing a closed chat must not save its place again. */
export function onForgetChatScroll(listener: (id: string) => void): () => void {
  forgetListeners.add(listener);
  return () => {
    forgetListeners.delete(listener);
  };
}

export function anchorPrompt(text: string): string {
  return text.trim().slice(0, 80);
}

/**
 * Index of the anchored turn among mounted turns, or -1 when it is not mounted.
 * Turns added while the chat was away push it further from the end.
 */
export function findAnchorTurn(prompts: readonly string[], anchor: Pick<ChatAnchor, "fromEnd" | "prompt">): number {
  const expected = prompts.length - 1 - anchor.fromEnd;
  if (!anchor.prompt) return expected >= 0 ? expected : -1;
  if (expected >= 0 && prompts[expected] === anchor.prompt) return expected;
  let best = -1;
  prompts.forEach((prompt, i) => {
    if (prompt !== anchor.prompt) return;
    if (best < 0 || Math.abs(i - expected) < Math.abs(best - expected)) best = i;
  });
  return best;
}

export function chatScrollFor(id: string): number | null {
  const value = scrollByChat.get(id);
  return value == null ? null : value.top;
}

/** The chat was following its end when it was left. */
export function chatScrollNearBottom(id: string): boolean {
  return scrollByChat.get(id)?.nearBottom ?? false;
}

export function forgetChatScroll(id: string) {
  if (!id) return;
  scrollByChat.delete(id);
  for (const listener of forgetListeners) listener(id);
}

/**
 * A chat that has not been opened yet starts at the end and follows.
 * One already opened keeps the place it was left, and follows only if that
 * place was the end.
 */
export function followWhenOpening(savedTop: number | null, nearBottom: boolean): boolean {
  if (savedTop == null) return true;
  return nearBottom;
}
