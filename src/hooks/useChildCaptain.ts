import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useCaptainRow, useCaptainSelect } from "./useCaptainSelect";
import { isAutoAuthor } from "../lib/captain";
import { childCardView, childClosed, type ChildCardView } from "../lib/captain-children";
import type { ChatMessage } from "../lib/chat-types";
import { captainCan, type CaptainOverview, type StoredCaptain } from "../lib/captain-settings";
import { captainError, captainOverview, closeChildCaptain, refreshCaptains, reopenChildCaptain, subscribeCaptains } from "../lib/captain-store";
import { useMainSlice } from "../views/main/context";

const LIVE = ["runningTurns"] as const;
const NONE = [] as const;
const OPEN = ["openSidebarChat"] as const;
/** Children the overview was asked about and did not have. */
const missing = new Set<string>();

export function useCaptainBoard(): CaptainOverview {
  return useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
}

/** Live state of one child card. A child the overview lacks counts as deleted only after a fresh look. */
export function useChildCard(item: { id: string; name: string; summary: string }): { card: ChildCardView; members: number } {
  const { runningTurns } = useMainSlice(LIVE);
  const { id } = item;
  const known = useCaptainSelect((board) => Boolean(id) && board.captains.some((row) => row.id === id));
  const [checked, setChecked] = useState(() => (missing.has(id) ? id : ""));
  const loaded = useCaptainSelect((board) => Boolean(board.loaded));
  useEffect(() => {
    if (!id || !loaded) return;
    if (known) {
      // Once seen, its absence needs no second look.
      missing.add(id);
      setChecked(id);
      return;
    }
    if (missing.has(id)) {
      setChecked(id);
      return;
    }
    let gone = false;
    void refreshCaptains().finally(() => {
      missing.add(id);
      if (!gone) setChecked(id);
    });
    return () => {
      gone = true;
    };
  }, [id, known, loaded]);
  const running = Boolean(id && runningTurns?.[id]);
  const card = useCaptainSelect((board) => childCardView(item, board, { settled: checked === id, running }));
  const members = useCaptainSelect((board) => (card.record ? board.members.filter((row) => row.captain_id === card.id).length : 0));
  return { card, members };
}

/** Close and reopen for one child. */
export function useChildToggle(row: StoredCaptain | undefined) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const allowed = Boolean(row?.child) && captainCan(row, "child_captains");
  const run = async (task: (id: string, home: string) => Promise<void>) => {
    if (!row || busy) return;
    setBusy(true);
    setError("");
    try {
      await task(row.id, row.home);
    } catch (e) {
      setError(captainError(e));
    } finally {
      setBusy(false);
    }
  };
  return { allowed, busy, error, close: () => run(closeChildCaptain), reopen: () => run(reopenChildCaptain) };
}

/** Whether this child is closed. A message reopens it, and servers send no event for that, so look again shortly. */
export function useChildClosed(id: string, messages: readonly ChatMessage[]): boolean {
  const closed = useCaptainSelect((board) => childClosed(board, id));
  const sent = closed ? messages.reduce((n, row) => n + (row.role === "user" && !isAutoAuthor(row.author_kind ?? "") ? 1 : 0), 0) : -1;
  const before = useRef({ id, sent });
  useEffect(() => {
    const prev = before.current;
    before.current = { id, sent };
    if (prev.id !== id || prev.sent < 0 || sent <= prev.sent) return;
    for (const wait of [1000, 3000, 7000]) {
      window.setTimeout(() => {
        if (childClosed(captainOverview(), id)) void refreshCaptains();
      }, wait);
    }
  }, [id, sent]);
  return closed;
}

/** A child captain's parent and how to get back to it. */
export function useChildParent(id: string) {
  const { openSidebarChat } = useMainSlice(NONE, OPEN);
  const row = useCaptainRow(id);
  const parentId = row?.child?.parent_captain_id;
  const parent = useCaptainSelect((board) => (parentId === undefined ? undefined : board.captains.find((captain) => captain.id === parentId)));
  const toggle = useChildToggle(row);
  return {
    row,
    parent,
    closed: row?.child?.phase === "closed",
    back: parent?.home ? () => void openSidebarChat(parent.home, parent.id) : undefined,
    toggle,
  };
}
