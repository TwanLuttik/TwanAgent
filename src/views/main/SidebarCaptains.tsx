import { memo, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import type { CaptainIcon } from "../../lib/captain-profile";
import type { CaptainBadge } from "../../lib/captain-settings";
import { captainSecondLine, loudestBadge, type CaptainLast } from "../../lib/captain-sidebar";
import { formatRelativeAge, relativeAgeTickMs } from "../../lib/relative-time";
import { childLabel } from "../../components/captain/ChildBits";
import type { SidebarChild, SidebarFamily } from "../../hooks/useSidebarChildren";
import { childAmong, SidebarChildren } from "./SidebarChildren";
import { SidebarSectionHeader } from "./SidebarSection";

export type SidebarCaptain = Partial<SidebarFamily> & { captain: CaptainIcon; badge: CaptainBadge; last: CaptainLast };

const NO_CHILDREN: readonly SidebarChild[] = [];

const DOT: Record<Exclude<CaptainBadge, "">, string> = {
  "needs you": "bg-warn",
  working: "animate-pulse bg-ok motion-reduce:animate-none",
  unread: "bg-accent",
};

function lineTone(badge: CaptainBadge, quiet: boolean): string {
  if (badge === "needs you") return "font-medium text-[color-mix(in_srgb,var(--color-warn)_80%,var(--color-ink))]";
  if (badge === "working") return "text-ink/75";
  if (badge === "unread") return "font-medium text-ink/90";
  return quiet ? "text-muted/70" : "text-muted";
}

/** Captains as a list of direct messages. */
export const SidebarCaptains = memo(function SidebarCaptains({
  rows,
  activeId,
  heldId,
  open,
  roomy,
  onToggle,
  onOpen,
  onMenu,
  onReopen,
  children,
}: {
  rows: readonly SidebarCaptain[];
  activeId: string;
  /** The captain whose menu is open. */
  heldId: string;
  open: boolean;
  /** The chats below are folded, so this list may grow. */
  roomy: boolean;
  onToggle: () => void;
  onOpen: (captain: CaptainIcon) => void;
  onMenu: (captain: CaptainIcon, x: number, y: number) => void;
  onReopen?: (captain: CaptainIcon) => void;
  children?: ReactNode;
}) {
  const listId = useId();
  const [now, setNow] = useState(() => Date.now());
  const ageKey = open ? rows.map((row) => row.last.updatedAt).join("\n") : "";
  useEffect(() => {
    if (!ageKey.trim()) return;
    const stamps = ageKey.split("\n");
    let timer = 0;
    const arm = () => {
      const at = Date.now();
      setNow(at);
      let wait = 60_000;
      for (const stamp of stamps) wait = Math.min(wait, relativeAgeTickMs(stamp, at));
      timer = window.setTimeout(arm, wait);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [ageKey]);

  const loudest = open ? "" : loudestBadge(rows.flatMap((row) => [row.badge, ...(row.children ?? []).map((kid) => kid.badge)]));
  const mark = useMemo(
    () => (loudest ? <span role="img" aria-label={loudest} title={loudest} className={`size-1.5 rounded-full ${DOT[loudest]}`} /> : null),
    [loudest],
  );
  return (
    <div className={`relative z-20 flex flex-col px-2 pb-1.5 ${!open ? "shrink-0" : roomy ? "max-h-[min(60%,calc(100%-320px))] min-h-[74px]" : "max-h-[45%] min-h-[74px]"}`}>
      <SidebarSectionHeader
        label="Captains"
        open={open}
        count={rows.length}
        controls={listId}
        mark={mark}
        onToggle={onToggle}
      />
      <div id={listId} hidden={!open} className={`no-scrollbar min-h-0 overflow-y-auto ${roomy ? "" : "max-h-[240px]"}`}>
        {open ? (
          <div className="flex flex-col gap-0.5">
            {rows.map(({ captain, badge, last, status, children: kids = NO_CHILDREN, closed = NO_CHILDREN }, index) => {
              const line = status === "closed" ? { text: childLabel(status), quiet: true } : captainSecondLine(badge, last);
              const age = last.preview || last.hidden || badge ? formatRelativeAge(last.updatedAt, now) : "";
              return (
                <div key={captain.id}>
                  <CaptainRow
                    captain={captain}
                    badge={badge}
                    text={line.text}
                    quiet={line.quiet}
                    age={age}
                    updatedAt={last.updatedAt}
                    lineId={`${listId}-${index}`}
                    current={captain.id === activeId}
                    held={heldId === captain.id}
                    onOpen={onOpen}
                    onMenu={onMenu}
                  />
                  <SidebarChildren rows={kids} closed={closed} activeId={childAmong(activeId, kids, closed)} heldId={childAmong(heldId, kids, closed)} onOpen={onOpen} onMenu={onMenu} onReopen={onReopen} />
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
});

/** One captain. A tick of the clock renders only the rows whose age moved. */
const CaptainRow = memo(function CaptainRow({
  captain,
  badge,
  text,
  quiet,
  age,
  updatedAt,
  lineId,
  current,
  held,
  onOpen,
  onMenu,
}: {
  captain: CaptainIcon;
  badge: CaptainBadge;
  text: string;
  quiet: boolean;
  age: string;
  updatedAt: string;
  lineId: string;
  current: boolean;
  held: boolean;
  onOpen: (captain: CaptainIcon) => void;
  onMenu: (captain: CaptainIcon, x: number, y: number) => void;
}) {
  const unread = badge === "unread";
  const label = badge ? `${captain.name} · ${badge}` : captain.name;
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-describedby={lineId}
      aria-current={current ? "true" : undefined}
      onClick={() => onOpen(captain)}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(captain, event.clientX, event.clientY);
      }}
      className={`group/captain flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[8px] px-2 py-1 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-accent/30 focus-visible:ring-inset motion-reduce:transition-none ${
        current ? "bg-select" : held ? "bg-wash" : "hover:bg-wash"
      }`}
    >
      <span className="relative flex shrink-0">
        <CaptainAvatar color={captain.color} seed={captain.seed} className="size-8 [image-rendering:pixelated]" />
        {badge ? (
          <span
            aria-hidden
            className={`absolute -right-0.5 -bottom-0.5 flex rounded-full p-0.5 ${current ? "bg-select" : "bg-sidebar"}`}
          >
            <span className={`size-2 rounded-full ${DOT[badge]}`} />
          </span>
        ) : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span
            className={`min-w-0 flex-1 truncate text-[13px] leading-[18px] ${
              unread || badge === "needs you"
                ? "font-bold text-ink"
                : current || badge
                  ? "font-medium text-ink"
                  : "font-medium text-ink/85 group-hover/captain:text-ink"
            }`}
          >
            {captain.name}
          </span>
          {age ? (
            <span
              title={new Date(updatedAt).toLocaleString()}
              className={`shrink-0 text-[11px] leading-4 tabular-nums ${unread ? "font-medium text-ink/80" : "text-muted/75 group-hover/captain:text-muted"}`}
            >
              {age}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span id={lineId} className={`min-w-0 flex-1 truncate text-[12px] leading-4 ${lineTone(badge, quiet)}`}>
            {text}
          </span>
          {unread ? <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent ring-[3px] ring-accent/20" /> : null}
        </span>
      </span>
    </button>
  );
});
