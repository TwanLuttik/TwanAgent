import { scan } from "react-scan";

type Row = { count: number; ms: number; skippedCommit: number };

const counts = new Map<string, Row>();

scan({
  enabled: true,
  showToolbar: false,
  log: false,
  dangerouslyForceRunInProduction: true,
  onRender(_fiber, renders) {
    for (const render of renders) {
      const name = render.componentName || "(anonymous)";
      const row = counts.get(name) ?? { count: 0, ms: 0, skippedCommit: 0 };
      row.count += 1;
      row.ms += render.time ?? 0;
      if (render.didCommit === false) row.skippedCommit += 1;
      counts.set(name, row);
    }
  },
});

const app = await import("./render-scan-app.tsx");

export function start(root: HTMLElement) {
  app.start(root);
}

export function report() {
  return [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
}
