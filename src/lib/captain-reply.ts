import { withQuote, type Quote } from "./captain-timeline.ts";

/** The message each captain chat is about to reply to. */
const quotes = new Map<string, Quote>();
const listeners = new Set<() => void>();

export function replyQuote(chatId: string): Quote | null {
  return quotes.get(chatId) ?? null;
}

export function setReplyQuote(chatId: string, quote: Quote | null): void {
  if (!chatId || (!quote && !quotes.has(chatId))) return;
  if (quote) quotes.set(chatId, quote);
  else quotes.delete(chatId);
  for (const listener of listeners) listener();
}

export function subscribeReplyQuote(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Puts the waiting quote above a typed message. */
export function quotedPrompt(chatId: string, text: string): string {
  const quote = replyQuote(chatId);
  return quote && text ? withQuote(quote, text) : text;
}

export function focusComposer(chatId: string): void {
  requestAnimationFrame(() => {
    const all = [...document.querySelectorAll<HTMLTextAreaElement>("[data-composer-input]")];
    const input = all.find((el) => el.dataset.composerChat === chatId) ?? all[0];
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
}

const SEEN_KEY = "twanagent.captain-seen";
const SEEN_KEPT = 100;

function seenAll(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as unknown;
    return value && typeof value === "object" ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function loadSeen(chatId: string): string {
  const mark = seenAll()[chatId];
  return typeof mark === "string" ? mark : "";
}

export function saveSeen(chatId: string, mark: string): void {
  if (!chatId || !mark) return;
  const all = seenAll();
  if (all[chatId] === mark) return;
  delete all[chatId];
  all[chatId] = mark;
  const ids = Object.keys(all);
  for (const id of ids.slice(0, Math.max(0, ids.length - SEEN_KEPT))) delete all[id];
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(all));
  } catch {
    // The divider is a nicety.
  }
}
