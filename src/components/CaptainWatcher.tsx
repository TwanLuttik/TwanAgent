import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { answerCaptainApproval, captainOverview, captainRecord, markCaptainSeen, onCaptainActivity, startCaptains, subscribeCaptains } from "../lib/captain-store";
import type { CaptainOverview } from "../lib/captain-settings";
import { addNotice, liveNotices, noticeFrom, type CaptainNotice } from "../lib/captain-notice";
import { profileFromStored } from "../lib/captain-profile";
import { isCaptainProject } from "../lib/create-captain";
import { folderName, projectKey } from "../lib/project-rows";
import { useMain } from "../views/main/context";
import { CaptainNoticeStack, type NoticeFace } from "./captain/CaptainNotice";

const PLAIN_FACE: NoticeFace = { avatar: "wave", color: "blue", seed: 0 };
let noticeCount = 0;

export function useCaptains(): CaptainOverview {
  return useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
}

/** Keeps captain state fresh and speaks up when a captain off screen has news. */
export function CaptainWatcher() {
  const { activeId, splitChatIds, openSidebarChat, allProjectGroups } = useMain();
  const snapshot = useCaptains();
  const [notices, setNotices] = useState<CaptainNotice[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const shownRef = useRef<string[]>([]);
  shownRef.current = [String(activeId ?? ""), ...(splitChatIds ?? [])];
  const [focused, setFocused] = useState(() => document.hasFocus());

  useEffect(() => {
    startCaptains();
    const stopListening = onCaptainActivity((activity) => {
      // Rows arrive oldest first, so a captain's latest news is the one kept.
      const fresh = activity
        .filter((row) => row.notify && captainRecord(row.captain_id)?.child?.phase !== "closed" && !(document.hasFocus() && shownRef.current.includes(row.captain_id)))
        .map((row) => noticeFrom(row, String(++noticeCount), captainOverview().approvals));
      if (!fresh.length) return;
      setNow(Date.now());
      setNotices((prev) => fresh.reduce<CaptainNotice[]>(addNotice, prev));
    });
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      stopListening();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const shown = [String(activeId ?? ""), ...(splitChatIds ?? [])].filter(Boolean).join(" ");
  useEffect(() => {
    if (!focused || !shown) return;
    const ids = new Set(shown.split(" "));
    for (const row of snapshot.captains) {
      if (ids.has(row.id) && row.activity > row.seen) markCaptainSeen(row.id);
    }
    setNotices((prev) => (prev.some((row) => ids.has(row.captainId)) ? prev.filter((row) => !ids.has(row.captainId)) : prev));
  }, [snapshot, shown, focused]);

  const showing = notices.length > 0;
  useEffect(() => {
    if (!showing) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 20_000);
    return () => window.clearInterval(id);
  }, [showing, focused]);

  const visible = useMemo(() => liveNotices(notices, snapshot.approvals), [notices, snapshot.approvals]);
  useEffect(() => {
    setNotices((prev) => liveNotices(prev, snapshot.approvals));
  }, [snapshot.approvals]);

  const dismiss = (key: string) => setNotices((prev) => prev.filter((row) => row.key !== key));
  const open = (notice: CaptainNotice) => {
    const home = captainRecord(notice.captainId)?.home || notice.home;
    if (home) void openSidebarChat(home, notice.captainId);
  };

  return (
    <CaptainNoticeStack
      notices={visible}
      awake={focused}
      now={now}
      faceOf={(id) => {
        const row = captainRecord(id);
        return (row && profileFromStored(row)) || PLAIN_FACE;
      }}
      projectOf={(notice) => {
        const row = captainRecord(notice.captainId);
        const home = row?.home || notice.home;
        if (!isCaptainProject(home)) return "";
        const key = projectKey(home);
        const named = allProjectGroups?.find((group) => group.path && projectKey(group.path) === key)?.name;
        // A server project's folder on this machine is only an id.
        return named || (row?.remote ? "" : folderName(home));
      }}
      answerOf={(notice) => {
        const row = notice.approvalId ? snapshot.approvals.find((item) => item.id === notice.approvalId) : undefined;
        if (!row) return undefined;
        return (allow) => {
          dismiss(notice.key);
          void answerCaptainApproval(row, allow).catch(() => open(notice));
        };
      }}
      onOpen={(notice) => {
        dismiss(notice.key);
        open(notice);
      }}
      onDismiss={dismiss}
      onClear={() => setNotices([])}
    />
  );
}
