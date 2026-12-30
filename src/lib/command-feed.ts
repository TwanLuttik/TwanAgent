import {
  commandIdsToCheck,
  getCommandRuns,
  isCommandStreamEvent,
  noteCommandStream,
  reconcileCommandRuns,
  SAMPLE_CHAT_ID,
  subscribeCommandRuns,
} from "./command-run";
import { liveCommands, onLocalTurn } from "./tauri";

const CHECK_MS = 1500;
/** A `cmd &` that fails at startup is usually gone this soon after the tool returns. */
const EARLY_CHECK_MS = 400;

let started = false;


/**
 * One listener for every chat's commands, kept for the life of the window.
 * Per-turn listeners missed the exit once a turn was replaced or sealed.
 * While anything runs, the app process is also asked what is still alive.
 */
export function startCommandFeed(): void {
  if (started) return;
  started = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let checking = false;

  function schedule(delay: number) {
    const at = Date.now() + delay;
    if (timer !== undefined && due <= at) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(check, delay);
  }

  function check() {
    timer = undefined;
    const asked = commandIdsToCheck();
    if (!asked.length || checking) return;
    checking = true;
    liveCommands()
      .then((live) => reconcileCommandRuns(asked, live))
      .catch(() => undefined)
      .finally(() => {
        checking = false;
        if (commandIdsToCheck().length) schedule(CHECK_MS);
      });
  }

  let background = 0;
  subscribeCommandRuns(() => {
    const now = getCommandRuns().filter((run) => run.background && run.chatId !== SAMPLE_CHAT_ID).length;
    if (now > background) schedule(EARLY_CHECK_MS);
    else if (commandIdsToCheck().length) schedule(CHECK_MS);
    background = now;
  });

  void onLocalTurn((event) => {
    const id = event.stream_id;
    if (!id) return;
    if (isCommandStreamEvent(event.kind)) {
      noteCommandStream(id, { kind: event.kind, text: event.text, tool: event.tool_calls?.[0] ?? null });
    } else if (event.kind === "idle" && commandIdsToCheck().length) {
      schedule(0);
    }
  }).catch(() => undefined);
}
