import { useState } from "react";
import { Symbol } from "../../components/Symbol";
import { matchesSidebarQuery, sidebarBots } from "../../lib/all-projects";
import { botHomeSnapshot, mergeSidebarBots, sidebarBotHomes, subscribeBotHomes } from "../../lib/bot-homes";
import { useSyncExternalStore } from "react";
import { BotDialog } from "./BotDialog";
import { BotSidebarItem } from "./BotSidebarItem";
import { useMain, useSidebar } from "./context";

/** Bots under the search field, ahead of the project list. */
export function BotsNav({ query }: { query: string }) {
  const { activeId, allProjectGroups, createBot, openBot, openSidebarChat, removeBot, runningTurns } = useSidebar();
  const { shellWaits } = useMain();
  const homes = useSyncExternalStore(subscribeBotHomes, botHomeSnapshot, botHomeSnapshot);
  const needsYou = new Set(shellWaits.map((row) => row.chatId));
  const legacy = sidebarBots(allProjectGroups, runningTurns, needsYou);
  const listed = homes.ready ? sidebarBotHomes(homes.bots, runningTurns, needsYou) : [];
  const bots = (homes.ready ? mergeSidebarBots(listed, legacy) : legacy).filter((bot) =>
    matchesSidebarQuery(query, bot.title, bot.project),
  );
  const [dialog, setDialog] = useState(false);
  const searching = query.trim().length > 0;
  if (searching && bots.length === 0) return null;

  return (
    <div className="shrink-0 px-2 pt-1 pb-1">
      <div className="px-2 pb-1 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">Bots</div>
      <div className="flex max-h-52 flex-col gap-0.5 overflow-auto">
        {bots.map((bot) => (
          <BotSidebarItem
            key={bot.id}
            bot={bot}
            current={bot.id === activeId}
            onOpen={() => {
              if (!bot.path) void openBot(bot.id);
              else void openSidebarChat(bot.path, bot.id);
            }}
            onDelete={
              bot.path
                ? undefined
                : () => {
                    const home = homes.bots.find((row) => row.id === bot.id)?.home ?? "";
                    void removeBot(bot.id, home);
                  }
            }
          />
        ))}
      </div>
      {searching ? null : (
        <button
          type="button"
          onClick={() => setDialog(true)}
          className="mt-0.5 flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[13px] text-muted hover:bg-wash hover:text-ink"
        >
          <span className="flex size-[22px] shrink-0 items-center justify-center rounded-[7px] border border-dashed border-line">
            <Symbol name="plus" className="size-3" />
          </span>
          Create bot
        </button>
      )}
      {dialog ? (
        <BotDialog
          machines={homes.machines}
          onClose={() => setDialog(false)}
          onCreate={(home, name, instructions) => {
            void createBot(home, name, instructions);
            setDialog(false);
          }}
        />
      ) : null}
    </div>
  );
}
