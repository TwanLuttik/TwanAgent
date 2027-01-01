import { useEffect, useRef, useState } from "react";
import { isAutoAuthor } from "../lib/captain";
import { loadSeen, saveSeen } from "../lib/captain-reply";
import { firstUnread, seenMark, type FeedItem } from "../lib/captain-timeline";
import type { ChatMessage } from "../lib/chat-types";

/** History keeps arriving for a moment after a chat opens. */
const SETTLE_MS = 2500;

const prompts = (messages: readonly ChatMessage[]) => messages.reduce((n, row) => n + (row.role === "user" && !isAutoAuthor(row.author_kind ?? "") ? 1 : 0), 0);

/** Key of the first item that arrived while the reader was away. */
export function useCaptainUnread(chatId: string, messages: readonly ChatMessage[], items: readonly FeedItem[]): string {
  const [state, setState] = useState(() => ({ chatId, mark: loadSeen(chatId), frozen: null as string | null, sent: 0 }));
  let now = state;
  if (state.chatId !== chatId) {
    now = { chatId, mark: loadSeen(chatId), frozen: null, sent: 0 };
    setState(now);
  }
  const key = now.frozen ?? firstUnread(messages, items, now.mark);
  const latest = useRef({ key, sent: 0 });
  latest.current = { key, sent: prompts(messages) };
  const loaded = messages.length > 0;

  useEffect(() => {
    if (!loaded) return;
    const id = window.setTimeout(() => setState((s) => (s.chatId === chatId ? { ...s, frozen: latest.current.key, sent: latest.current.sent } : s)), SETTLE_MS);
    return () => window.clearTimeout(id);
  }, [chatId, loaded]);

  const mark = seenMark(messages);
  useEffect(() => {
    if (!mark) return;
    const keep = () => document.hasFocus() && saveSeen(chatId, mark);
    keep();
    window.addEventListener("focus", keep);
    return () => window.removeEventListener("focus", keep);
  }, [chatId, mark]);

  return now.frozen !== null && latest.current.sent > now.sent ? "" : key;
}
