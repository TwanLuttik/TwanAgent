import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { GridLoader } from "../../components/GridLoader";
import { RunningElapsed } from "../../components/RunningElapsed";
import { menuPanelClass } from "../../components/ui/styles";
import { Symbol } from "../../components/Symbol";
import { useTurnActivity } from "../../hooks/useLiveTurns";
import type { SidebarActivityItem } from "../../lib/all-projects";
import { conversationActivityLabel, sidebarActivityIcon, type ChatMessage } from "../../lib/core";
import { providerProfile } from "../../lib/provider";
import { isProviderRetryStatus, type RunningTurn } from "../../lib/turn";

/** One ease for the dock rows and their tips. */
const DOCK_EASE = [0.22, 1, 0.36, 1] as const;

/** Custom model routes live outside React. Pass this along so a changed route redraws the marks. */
export function dockProviders(items: readonly SidebarActivityItem[]): string {
  return items.map((item) => providerProfile(item.model).id).join(",");
}

/** Running and finished chats, as rows in the dock above Usage. Finished sits under running. */
export const ActivityDock = memo(function ActivityDock({
  items,
  activeId,
  runningTurns,
  runningStartedAt,
  providers = "",
  onOpen,
}: {
  items: SidebarActivityItem[];
  providers?: string;
  activeId: string;
  runningTurns: Readonly<Record<string, RunningTurn>>;
  runningStartedAt: (id: string) => number;
  onOpen: (path: string, id: string) => void;
}) {
  const running = useMemo(() => items.filter((item) => item.status === "running"), [items]);
  const finished = useMemo(() => items.filter((item) => item.status === "finished"), [items]);
  const one = running.length === 1 ? running[0] : null;
  return (
    <AnimatePresence initial={false}>
      {running.length ? (
        <DockRow
          key="running"
          items={running}
          activeId={among(running, activeId)}
          label={one ? one.title : `${running.length} running`}
          ariaLabel={one ? one.title : `${running.length} running chats`}
          clock={one ? runningStartedAt(one.id) : 0}
          providers={providers}
          running
          turns={runningTurns}
          onOpen={onOpen}
        />
      ) : null}
      {finished.length ? (
        <DockRow
          key="finished"
          items={finished}
          activeId={among(finished, activeId)}
          label={finished.length === 1 ? finished[0]!.title : `${finished.length} finished`}
          ariaLabel={finished.length === 1 ? finished[0]!.title : `${finished.length} finished chats`}
          clock={0}
          providers={providers}
          onOpen={onOpen}
        />
      ) : null}
    </AnimatePresence>
  );
});

/** The open chat only matters to the row that holds it. */
function among(items: SidebarActivityItem[], id: string): string {
  return items.some((item) => item.id === id) ? id : "";
}

const DockRow = memo(function DockRow({
  items,
  activeId,
  label,
  ariaLabel,
  clock,
  running = false,
  turns,
  onOpen,
}: {
  items: SidebarActivityItem[];
  activeId: string;
  label: string;
  ariaLabel: string;
  clock: number;
  providers?: string;
  running?: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  onOpen: (path: string, id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const openTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(openTimer.current), []);
  const only = items.length === 1 ? items[0] : null;
  const model = badgeModel(items);
  function arm() {
    window.clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(() => setOpen(true), 280);
  }
  function disarm() {
    window.clearTimeout(openTimer.current);
    setOpen(false);
  }
  const selected = items.some((item) => item.id === activeId);
  return (
    <div className="relative" onMouseEnter={arm} onMouseLeave={disarm}>
      <motion.div
        initial={{ height: 0, opacity: 0 }}
        animate={{ height: "auto", opacity: 1 }}
        exit={{ height: 0, opacity: 0 }}
        transition={{ duration: reduceMotion ? 0 : 0.22, ease: DOCK_EASE }}
        className="overflow-hidden"
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={ariaLabel}
          onClick={() => {
            if (only) onOpen(only.path, only.id);
          }}
          className={`flex w-full items-center gap-2 rounded-[6px] px-2 py-[5px] text-left text-[13px] ${
            selected || open ? "bg-wash-strong text-ink" : "text-ink/90 hover:bg-wash"
          }`}
        >
          {running ? (
            <GridLoader size={14} label="Running" />
          ) : model != null ? (
            <ProviderMark model={model} large />
          ) : (
            <Symbol name="checkmark" className="size-4 shrink-0 text-ok" />
          )}
          <motion.span
            key={label}
            initial={{ opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.16, ease: DOCK_EASE }}
            className="min-w-0 flex-1 truncate"
          >
            {label}
          </motion.span>
          {clock > 0 ? (
            <RunningElapsed startedAt={clock} className="shrink-0 text-[11px] tabular-nums text-muted" />
          ) : null}
        </button>
      </motion.div>
      <AnimatePresence>
        {open ? (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 2 }}
            transition={{ duration: reduceMotion ? 0 : 0.15, ease: DOCK_EASE }}
            className="absolute bottom-full left-0 z-40 pb-1.5"
          >
            <div
              role="tooltip"
              className={`w-64 ${menuPanelClass}`}
            >
              {items.length > 1 ? (
                <div className="px-2 pt-1 pb-0.5 text-[10px] font-medium text-muted">
                  {running ? `${items.length} running` : `${items.length} finished`}
                </div>
              ) : null}
              <div className="flex flex-col gap-1">
                {items.map((item) => (
                  <RunningTipRow
                    key={`${item.path}\t${item.id}`}
                    item={item}
                    selected={item.id === activeId}
                    turns={turns}
                    running={running}
                    onOpen={onOpen}
                  />
                ))}
              </div>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
});

/** One provider mark when every running chat uses it. Null when they differ. */
function badgeModel(running: SidebarActivityItem[]): string | null {
  const ids = new Set(running.map((item) => providerProfile(item.model).id));
  if (ids.size !== 1) return null;
  return running.find((item) => item.model.trim())?.model ?? "";
}

function ProviderMark({ model, large = false }: { model: string; large?: boolean }) {
  const profile = providerProfile(model);
  const tone = profile.id === "anthropic" ? "text-[#d97757]" : profile.id === "minimax" ? "" : "usage-mark-xai";
  const size = large ? "size-4" : "size-3";
  return (
    <span className={`flex ${large ? "size-5" : "size-3"} shrink-0 items-center justify-center ${tone}`}>
      <Symbol name={profile.symbol} colored={profile.id === "minimax"} className={`${size} shrink-0`} />
    </span>
  );
}

function RunningTipRow({
  item,
  selected,
  turns,
  running = false,
  onOpen,
}: {
  item: SidebarActivityItem;
  selected: boolean;
  turns?: Readonly<Record<string, RunningTurn>>;
  running?: boolean;
  onOpen: (path: string, id: string) => void;
}) {
  // Only the open tip shows activity, so only these rows follow it.
  const activity = useTurnActivity(turns, item.id);
  const preview = turns ? conversationActivityLabel(activity) : "";
  const live = preview.replace(/(…|\.\.\.)$/u, "").trim();
  const caption = live || item.project;
  const activityIcon = live ? sidebarActivityIcon(caption) : "folder";
  const down = Boolean(running && isProviderRetryStatus(caption));
  return (
    <button
      type="button"
      onClick={() => onOpen(item.path, item.id)}
      className={`flex w-full items-center gap-2.5 rounded-lg px-1.5 py-1.5 text-left ${
        selected ? "bg-wash-strong" : "hover:bg-wash"
      }`}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-inset/80">
        <ProviderMark model={item.model} large />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block min-w-0 truncate text-[13px] leading-4 font-medium text-ink">{item.title}</span>
        <span className={`mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 ${down ? "text-warn" : "text-muted"}`}>
          <Symbol name={activityIcon} className="size-3 shrink-0" />
          <span className="min-w-0 truncate" title={caption}>
            {caption}
          </span>
        </span>
      </span>
      {running ? <GridLoader label="Running" /> : null}
    </button>
  );
}

export function todoSignature(messages: ChatMessage[]): string {
  let sig = "";
  for (const message of messages) {
    if (message.role !== "assistant" || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      if (call.name !== "todo_write") continue;
      sig += `${call.id}:${call.arguments}\n`;
    }
  }
  return sig;
}
