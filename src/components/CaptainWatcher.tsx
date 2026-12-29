import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { captainOverview, captainRecord, markCaptainSeen, onCaptainActivity, startCaptains, subscribeCaptains } from "../lib/captain-store";
import type { CaptainNews, CaptainOverview } from "../lib/captain-settings";
import { useMain } from "../views/main/context";
import { Symbol } from "./Symbol";

type Notice = Pick<CaptainNews, "captain_id" | "name" | "home" | "kind" | "text"> & { key: string };
let noticeCount = 0;

export function useCaptains(): CaptainOverview {
  return useSyncExternalStore(subscribeCaptains, captainOverview, captainOverview);
}

/** Keeps captain state fresh and speaks up when a captain off screen has news. */
export function CaptainWatcher() {
  const { activeId, splitChatIds, openSidebarChat } = useMain();
  const snapshot = useCaptains();
  const [notices, setNotices] = useState<Notice[]>([]);
  const shownRef = useRef<string[]>([]);
  shownRef.current = [String(activeId ?? ""), ...(splitChatIds ?? [])];
  const [focused, setFocused] = useState(() => document.hasFocus());

  useEffect(() => {
    let gone = false;
    startCaptains();
    const stopListening = onCaptainActivity((activity) => {
      for (const row of [...activity].reverse()) {
        if (!row.notify) continue;
        if (document.hasFocus() && shownRef.current.includes(row.captain_id)) continue;
        noticeCount += 1;
        const key = String(noticeCount);
        setNotices((prev) => [...prev.filter((item) => item.captain_id !== row.captain_id).slice(-2), { ...row, key }]);
        setTimeout(() => {
          if (!gone) setNotices((prev) => prev.filter((item) => item.key !== key));
        }, row.kind === "update" ? 10000 : 20000);
      }
    });
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      gone = true;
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
    setNotices((prev) => (prev.some((row) => ids.has(row.captain_id)) ? prev.filter((row) => !ids.has(row.captain_id)) : prev));
  }, [snapshot, shown, focused]);

  if (!notices.length) return null;
  return (
    <div className="fixed right-4 bottom-4 z-[70] flex w-80 max-w-[calc(100%-2rem)] flex-col gap-2" aria-live="polite">
      {notices.map((notice) => {
        const dismiss = () => setNotices((prev) => prev.filter((row) => row.key !== notice.key));
        return (
          <div key={notice.key} className="flex items-start gap-2 rounded-[10px] border border-line bg-canvas p-3 shadow-lg">
            <button
              type="button"
              className="min-w-0 flex-1 cursor-pointer text-left"
              onClick={() => {
                dismiss();
                const home = captainRecord(notice.captain_id)?.home || notice.home;
                if (home) void openSidebarChat(home, notice.captain_id);
              }}
            >
              <span className={`block truncate text-[13px] font-semibold ${notice.kind === "error" ? "text-err" : notice.kind === "needs_you" ? "text-warn" : "text-ink"}`}>
                {notice.name || "Captain"}
                {notice.kind === "needs_you" ? " needs you" : ""}
              </span>
              <span className="mt-0.5 line-clamp-3 text-[12px] leading-snug text-muted">{notice.text}</span>
            </button>
            <button type="button" aria-label="Dismiss" onClick={dismiss} className="cursor-pointer p-0.5 text-muted hover:text-ink">
              <Symbol name="xmark" className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
