import { useEffect, useState } from "react";
import { endedCommandRun, useCommandRun, type CommandRun } from "../lib/command-run";

/** Commands shorter than this never open the card, so quick checks do not flicker. */
const APPEAR_MS = 250;
/** Long enough to show the result and for the next command to take the same card. */
const LINGER_MS = 700;

type Shown = { chatId: string; id: string };

/** The command card's content. Paces the store so the card does not blink between commands. */
export function useShownCommand(chatId: string): CommandRun | null {
  const run = useCommandRun(chatId);
  const [shown, setShown] = useState<Shown | null>(() => (run ? { chatId, id: run.id } : null));
  const current = shown?.chatId === chatId ? shown : null;

  // Remember what is up, so a later command swaps in and an ending can linger.
  const direct = run && (current || run.watching || run.background || Date.now() - run.startedAt >= APPEAR_MS);
  if (run && direct && current?.id !== run.id) setShown({ chatId, id: run.id });
  if (shown && !current && !run) setShown(null);

  const waitingId = run && !direct ? run.id : "";
  const waitingFrom = run?.startedAt ?? 0;
  useEffect(() => {
    if (!waitingId) return;
    const left = Math.max(0, APPEAR_MS - (Date.now() - waitingFrom));
    const timer = window.setTimeout(() => setShown({ chatId, id: waitingId }), left);
    return () => window.clearTimeout(timer);
  }, [chatId, waitingId, waitingFrom]);

  const lingering = !run && current ? endedCommandRun(chatId, current.id) : null;
  if (current && !run && !lingering) setShown(null);
  useEffect(() => {
    if (!lingering) return;
    const left = Math.max(0, LINGER_MS - (Date.now() - (lingering.endedAt ?? 0)));
    const timer = window.setTimeout(() => setShown(null), left);
    return () => window.clearTimeout(timer);
  }, [lingering]);

  if (run) return direct ? run : null;
  return lingering;
}
