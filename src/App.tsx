import { useEffect } from "react";
import { LiveSocketDebug } from "./components/LiveSocketDebug";
import { PerformanceOverlay } from "./components/PerformanceOverlay";
import { startServerReachWatch } from "./lib/server-reach";
import { startStorageChecks } from "./lib/storage-store";
import * as api from "./lib/tauri";
import { MainView } from "./views/MainView";

export function App() {
  useEffect(
    () =>
      startServerReachWatch({
        listAgentServers: () => api.listAgentServers(),
        agentServerOnline: (id) => api.agentServerOnline(id),
      }),
    [],
  );
  useEffect(startStorageChecks, []);
  return (
    <div className="h-full overflow-hidden bg-sidebar">
      <MainView />
      <LiveSocketDebug />
      <PerformanceOverlay />
    </div>
  );
}
