import { useState } from "react";
import { childStatus, closeNeedsConfirm, closePrompt, nestCaptains, type ChildStatus } from "../lib/captain-children";
import type { CaptainIcon } from "../lib/captain-profile";
import { captainCan, type CaptainBadge, type CaptainOverview } from "../lib/captain-settings";
import { shareRows } from "../lib/captain-share";
import type { CaptainLast } from "../lib/captain-sidebar";
import { captainError, captainOverview, captainRecord, closeChildCaptain, reopenChildCaptain } from "../lib/captain-store";
import { keepSame, sameData } from "../lib/keep-same";
import { useStableCallback } from "./useStableCallback";

export type SidebarChild = {
  captain: CaptainIcon;
  badge: CaptainBadge;
  status: ChildStatus;
  /** A closed child that can be reopened from its row. */
  reopenable?: boolean;
};
export type SidebarFamily = {
  captain: CaptainIcon;
  badge: CaptainBadge;
  last: CaptainLast;
  /** Set on a child shown at top level because its parent is missing. */
  status?: ChildStatus;
  children: SidebarChild[];
  closed: SidebarChild[];
};

const NO_LAST: CaptainLast = { preview: "", updatedAt: "", hidden: false };

const idOf = (row: { captain: CaptainIcon }) => row.captain.id;

function shareFamily(prev: SidebarFamily, next: SidebarFamily): SidebarFamily {
  const children = shareRows(prev.children, next.children, idOf);
  const closed = shareRows(prev.closed, next.closed, idOf);
  const merged = { ...next, captain: keepSame(prev.captain, next.captain), last: keepSame(prev.last, next.last), children, closed };
  return sameData(prev, merged) ? prev : merged;
}

/** Rows that read the same keep their identity, so only a changed row renders. */
export const shareFamilies = (prev: SidebarFamily[], next: SidebarFamily[]) => shareRows(prev, next, idOf, shareFamily);

/** Nesting, closing, and reopening for the captains in the sidebar. */
export function useSidebarChildren({
  captains,
  board,
  activeId,
  running,
  asking,
  badgeOf,
  open,
}: {
  captains: readonly CaptainIcon[];
  board: CaptainOverview;
  activeId: string;
  running: (id: string) => boolean;
  asking: (id: string) => boolean;
  badgeOf: (id: string) => CaptainBadge;
  open: (captain: CaptainIcon) => void;
}) {
  const [confirming, setConfirming] = useState<{ captain: CaptainIcon; text: string; action: string } | null>(null);
  const [problem, setProblem] = useState<{ name: string; text: string } | null>(null);

  const statusOf = (id: string, view = board): ChildStatus | undefined => {
    const row = view.captains.find((captain) => captain.id === id);
    return row?.child ? childStatus(view, row, { running: running(id), asking: asking(id) }) : undefined;
  };
  const families = nestCaptains(captains, board);
  const child = (captain: CaptainIcon): SidebarChild => {
    const status = statusOf(captain.id) ?? "waiting";
    const reopenable = status === "closed" && captainCan(board.captains.find((row) => row.id === captain.id), "child_captains");
    return { captain, badge: badgeOf(captain.id), status, reopenable };
  };
  const rows = (last: ReadonlyMap<string, CaptainLast>): SidebarFamily[] =>
    families.map((family) => ({
      captain: family.captain,
      badge: badgeOf(family.captain.id),
      last: last.get(family.captain.id) ?? NO_LAST,
      status: statusOf(family.captain.id),
      children: family.children.map(child),
      closed: family.closed.map(child),
    }));

  const attempt = (captain: CaptainIcon, task: Promise<void>) => {
    task.catch((error) => setProblem({ name: captain.name, text: captainError(error) }));
  };
  const close = (captain: CaptainIcon) => {
    setConfirming(null);
    const parentId = captainRecord(captain.id)?.child?.parent_captain_id;
    const parent = captains.find((row) => row.id === parentId);
    if (parent && captain.id === activeId) open(parent);
    attempt(captain, closeChildCaptain(captain.id, captain.path));
  };
  const reopen = useStableCallback((captain: CaptainIcon) => attempt(captain, reopenChildCaptain(captain.id, captain.path)));
  const confirm = useStableCallback(() => {
    if (confirming) close(confirming.captain);
  });
  const cancel = useStableCallback(() => setConfirming(null));
  const dismiss = useStableCallback(() => setProblem(null));

  /** The close or reopen entry for this captain's menu. */
  const actionFor = (captain: CaptainIcon): { label: string; run: () => void } | null => {
    const row = captainRecord(captain.id);
    if (!row?.child || !captainCan(row, "child_captains")) return null;
    if (row.child.phase === "closed") return { label: "Reopen", run: () => reopen(captain) };
    return {
      label: "Close",
      run: () => {
        const status = statusOf(captain.id, captainOverview());
        if (status && closeNeedsConfirm(status)) setConfirming({ captain, ...closePrompt(captain.name, status) });
        else close(captain);
      },
    };
  };

  return {
    /** Only top-level rows show a preview. */
    tops: families.map((family) => family.captain),
    rows,
    actionFor,
    reopen,
    confirming,
    confirm,
    cancel,
    problem,
    dismiss,
  };
}
