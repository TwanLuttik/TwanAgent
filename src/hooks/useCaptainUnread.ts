import { useEffect, useMemo, useReducer, useRef } from "react";
import { isAutoAuthor } from "../lib/captain";
import { loadSeen, saveSeen } from "../lib/captain-reply";
import { firstUnread, seenMark, type FeedItem } from "../lib/captain-timeline";
import type { ChatMessage } from "../lib/chat-types";

/** History keeps arriving for a moment after a chat opens. */
const SETTLE_MS = 2500;

const prompts = (messages: readonly ChatMessage[]) => messages.reduce((n, row) => n + (row.role === "user" && !isAutoAuthor(row.author_kind ?? "") ? 1 : 0), 0);

type Held = { chatId: string; mark: string; frozen: string | null; sent: number };

const opened = (chatId: string): Held => ({ chatId, mark: loadSeen(chatId), frozen: null, sent: 0 });

/** Key of the first item that arrived while the reader was away. */
export function useCaptainUnread(chatId: string, messages: readonly ChatMessage[], items: readonly FeedItem[]): string {
  const held = useRef<Held | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  if (held.current?.chatId !== chatId) held.current = opened(chatId);
  const now = held.current;
  const { frozen, mark: seen } = now;
  const key = useMemo(() => frozen ?? firstUnread(messages, items, seen), [frozen, messages, items, seen]);
  const sent = useMemo(() => prompts(messages), [messages]);
  const latest = useRef({ key, sent });
  latest.current = { key, sent };
  const loaded = messages.length > 0;

  useEffect(() => {
    if (!loaded) return;
    const id = window.setTimeout(() => {
      const at = held.current;
      if (at?.chatId !== chatId) return;
      // What is on screen stays, so this alone needs no render.
      if (at.frozen !== null && at.frozen !== latest.current.key) redraw();
      at.frozen = latest.current.key;
      at.sent = latest.current.sent;
    }, SETTLE_MS);
    return () => window.clearTimeout(id);
  }, [chatId, loaded]);

  const mark = useMemo(() => seenMark(messages), [messages]);
  useEffect(() => {
    if (!mark) return;
    const keep = () => document.hasFocus() && saveSeen(chatId, mark);
    keep();
    window.addEventListener("focus", keep);
    return () => window.removeEventListener("focus", keep);
  }, [chatId, mark]);

  return frozen !== null && sent > now.sent ? "" : key;
}
