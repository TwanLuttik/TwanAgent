import { useEffect, useMemo, useState } from "react";
import { assembleContextPanel, type ContextPanelModel } from "../lib/context-panel";
import { parsePermissionMode } from "../lib/permission";
import { planModeSystemLine, type PlanModeState } from "../lib/plan";
import { providerProfile } from "../lib/provider";
import { contextInspect, usageForConversation } from "../lib/tauri";
import { systemPrompt } from "../lib/turn-prompt";
import { useMainSlice } from "../views/main/context";
import { useChatUsage } from "./useLiveTurns";

export type ContextLoad =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; panel: ContextPanelModel };

const FIELDS = ["activeId", "contextWindow", "mcpServers", "messages", "model", "permission", "planMode", "remoteWorkspace", "skills", "workspace"] as const;
const LOADING: ContextLoad = { phase: "loading" };

function planLine(model: string, mode: "off" | "pending" | "on"): string {
  if (!model || !providerProfile(model).planMode || mode === "off") return "";
  const state: PlanModeState = mode === "pending" ? "Pending" : "Active";
  return planModeSystemLine(state);
}

/** What fills the open chat's context. A hidden tab does not read it. */
export function useContextPanel(active: boolean): { load: ContextLoad; chatKey: string; retry: () => void } {
  const { activeId, contextWindow, mcpServers, messages, model, permission, planMode, remoteWorkspace, skills, workspace } =
    useMainSlice(FIELDS);
  const [held, setHeld] = useState<{ key: string; load: ContextLoad } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const chatId = String(activeId ?? "");
  const folder = String(workspace ?? "");
  const modelId = String(model ?? "");
  const chatKey = `${folder}\n${chatId}`;
  const messageCount = Array.isArray(messages) ? messages.length : 0;
  const live = useChatUsage(activeId) ?? null;
  const livePrompt = live?.promptTokens ?? 0;
  const liveCache = live?.cacheReadTokens ?? 0;

  const system = useMemo(
    () =>
      String(
        systemPrompt(folder, parsePermissionMode(permission), "", mcpServers, skills, remoteWorkspace, modelId, planLine(modelId, planMode))
          .content ?? "",
      ),
    [folder, mcpServers, modelId, permission, planMode, remoteWorkspace, skills],
  );

  useEffect(() => {
    if (!active) return;
    let cancel = false;
    const window = Number(contextWindow) || 0;
    Promise.all([
      contextInspect({
        workspace: folder,
        conversationId: chatId,
        model: modelId,
        permission: String(permission ?? ""),
        contextWindow: window,
        system,
      }),
      chatId ? usageForConversation(chatId, folder).catch(() => []) : Promise.resolve([]),
    ])
      .then(([inspect, events]) => {
        if (cancel) return;
        const panel = assembleContextPanel({
          inspect,
          events,
          window: window || inspect.context_window || 0,
          live: livePrompt > 0 ? { promptTokens: livePrompt, cacheReadTokens: liveCache } : null,
        });
        setHeld({ key: chatKey, load: { phase: "ready", panel } });
      })
      .catch((err: unknown) => {
        if (cancel) return;
        const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
        // A failed refresh keeps what is already on screen.
        setHeld((prev) => (prev?.key === chatKey && prev.load.phase === "ready" ? prev : { key: chatKey, load: { phase: "error", message } }));
      });
    return () => {
      cancel = true;
    };
  }, [active, attempt, chatId, chatKey, contextWindow, folder, liveCache, livePrompt, messageCount, modelId, permission, system]);

  const retry = () => {
    setHeld(null);
    setAttempt((n) => n + 1);
  };

  return { load: held?.key === chatKey ? held.load : LOADING, chatKey, retry };
}
