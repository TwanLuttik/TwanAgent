import { useContextPanel } from "../../hooks/useContextPanel";
import { useMainSlice } from "../../views/main/context";
import { Button } from "../ui";
import { ContextSkeleton, ContextView } from "./context/ContextView";
import { GitEmpty } from "./gitBits";

export function ContextPane({ active }: { active: boolean }) {
  const { load, chatKey, retry } = useContextPanel(active);
  const { startNewChat } = useMainSlice([], ["startNewChat"]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {load.phase === "loading" ? <ContextSkeleton /> : null}
      {load.phase === "error" ? (
        <GitEmpty icon="pane.context" title="Couldn't read this chat's context">
          {load.message ? <span className="block [overflow-wrap:anywhere]">{load.message}</span> : null}
          <span className="mt-3 flex justify-center">
            <Button size="sm" onClick={retry}>
              Try again
            </Button>
          </span>
        </GitEmpty>
      ) : null}
      {load.phase === "ready" ? <ContextView key={chatKey} panel={load.panel} onNewChat={() => void startNewChat()} /> : null}
    </div>
  );
}
