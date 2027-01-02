import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { calmMotion } from "../lib/captain-link";
import type { MemberTab } from "../lib/captain-member-view";
import { captainError } from "../lib/captain-store";

/** The page opens at the top. Once the reader goes to the end, new steps stay in view. */
export function useMemberScroll({ tab, stepMark, working, hasReport, loaded }: { tab: MemberTab; stepMark: string; working: boolean; hasReport: boolean; loaded: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(false);
  const [away, setAway] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const hadReport = useRef(hasReport);
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    follow.current = gap < 48 && el.scrollTop > 0;
    setAway(gap > 120);
    setScrolled(el.scrollTop > 4);
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (hasReport && !hadReport.current) el.scrollTop = 0;
    else if (working && tab === "activity" && follow.current) el.scrollTop = el.scrollHeight;
    if (loaded) hadReport.current = hasReport;
    measure();
  }, [stepMark, working, tab, hasReport, loaded, measure]);
  const toTop = useCallback(() => {
    follow.current = false;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, []);
  const toEnd = useCallback(() => {
    follow.current = true;
    setAway(false);
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: calmMotion() ? "auto" : "smooth" });
  }, []);
  return { scroller, away, scrolled, measure, toTop, toEnd };
}

export type StopPhase = "idle" | "confirm" | "stopping";

/** Stopping throws the work away, so the first click only asks. */
export function useConfirmStop(onStop: () => Promise<void>, onError: (text: string) => void) {
  const [phase, setPhase] = useState<StopPhase>("idle");
  useEffect(() => {
    if (phase === "idle") return;
    // A stop that never lands gives the button back.
    const id = window.setTimeout(() => setPhase("idle"), phase === "confirm" ? 4000 : 15000);
    return () => window.clearTimeout(id);
  }, [phase]);
  const click = () => {
    if (phase === "idle") return setPhase("confirm");
    if (phase !== "confirm") return;
    setPhase("stopping");
    onError("");
    onStop().catch((error: unknown) => {
      setPhase("idle");
      onError(captainError(error));
    });
  };
  const cancel = () => {
    if (phase === "confirm") setPhase("idle");
  };
  return { phase, click, cancel };
}

/** Copies text and says so for a moment. */
export function useCopied(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(id);
  }, [copied]);
  return [copied, () => void navigator.clipboard.writeText(text).then(() => setCopied(true), () => undefined)];
}
