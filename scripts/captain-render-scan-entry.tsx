// React Scan patches React here, before the app module loads.
import { scan } from "react-scan";
import "react-dom/client";

type Row = { count: number; ms: number };
type Fiber = { return: Fiber | null; type: any; elementType: any; stateNode: any };

const REGIONS: Record<string, string> = {
  AppSidebar: "sidebar",
  CaptainLive: "captain",
  CaptainHeader: "captain",
  CaptainTeamPane: "captain",
};

const nameOf = (f: Fiber): string => {
  const t = f.type;
  if (!t || typeof t === "string") return "";
  return t.displayName || t.name || t.type?.name || t.render?.name || "";
};

/** Renders count toward the sidebar or the captain views by the subtree they sit in. */
function regionOf(f: Fiber | null): string {
  for (let at = f; at; at = at.return) {
    const hit = REGIONS[nameOf(at)];
    if (hit) return hit;
  }
  return "other";
}

let recording = false;
let commits = 0;
let rows = new Map<string, Row>();
let regions: Record<string, Row> = {};

scan({
  enabled: true,
  showToolbar: false,
  log: false,
  dangerouslyForceRunInProduction: true,
  useOffscreenCanvasWorker: false,
  onCommitStart() {
    if (recording) commits++;
  },
  onRender(fiber, renders) {
    if (!recording) return;
    const region = regionOf(fiber as unknown as Fiber);
    for (const render of renders) {
      const ms = render.time ?? 0;
      const total = (regions[region] ??= { count: 0, ms: 0 });
      total.count += render.count || 1;
      total.ms += ms;
      if (region === "other") continue;
      const key = `${region}:${render.componentName || "(anonymous)"}`;
      let row = rows.get(key);
      if (!row) rows.set(key, (row = { count: 0, ms: 0 }));
      row.count += render.count || 1;
      row.ms += ms;
    }
  },
});

export function begin() {
  rows = new Map();
  regions = {};
  commits = 0;
  recording = true;
}

export function end() {
  recording = false;
  return { commits, regions, components: Object.fromEntries(rows) };
}

/** Loads the app after React Scan has patched React. */
export const loadApp = () => import("./captain-render-scan-app.tsx");
