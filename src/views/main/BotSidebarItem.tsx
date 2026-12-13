import { GridLoader } from "../../components/GridLoader";
import { BotAvatar } from "../../components/BotAvatar";
import type { SidebarBot } from "../../lib/all-projects";

/** One bot in the sidebar: generated mark, name, project, and a live state. */
export function BotSidebarItem({
  bot,
  current,
  onOpen,
  onDelete,
}: {
  bot: SidebarBot;
  current: boolean;
  onOpen: () => void;
  onDelete?: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={current ? "true" : undefined}
      onClick={onOpen}
      onContextMenu={
        onDelete
          ? (event) => {
              event.preventDefault();
              onDelete();
            }
          : undefined
      }
      className={`flex w-full min-w-0 items-center gap-2 rounded-[8px] px-2 py-1 text-left ${
        current ? "bg-select text-ink" : "text-ink hover:bg-wash"
      }`}
    >
      <BotAvatar seed={bot.id} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-4">{bot.title}</span>
        <span className="block truncate text-[11px] leading-4 text-muted">{bot.project}</span>
      </span>
      {bot.mark === "running" ? (
        <GridLoader label="Running" />
      ) : bot.mark === "needs-you" ? (
        <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="Needs you" />
      ) : null}
    </button>
  );
}
