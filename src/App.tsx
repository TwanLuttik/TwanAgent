import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { LiveSocketDebug } from "./components/LiveSocketDebug";
import { PerformanceOverlay } from "./components/PerformanceOverlay";
import { startServerReachWatch } from "./lib/server-reach";
import * as api from "./lib/tauri";
import { AssistantPill } from "./views/AssistantPill";
import { MainView } from "./views/MainView";

function assistantWindow(): boolean {
  try {
    return getCurrentWindow().label === "assistant";
  } catch {
    return false;
  }
}

const ASSISTANT_WINDOW = assistantWindow();
if (ASSISTANT_WINDOW) document.documentElement.dataset.assistantWindow = "1";

export function App() {
  useEffect(
    () =>
      startServerReachWatch({
        listAgentServers: () => api.listAgentServers(),
        agentServerOnline: (id) => api.agentServerOnline(id),
      }),
    [],
  );
  if (ASSISTANT_WINDOW) return <AssistantPill />;
  return (
    <div className="h-full overflow-hidden bg-sidebar">
      <MainView />
      <LiveSocketDebug />
      <PerformanceOverlay />
    </div>
  );
}
