// Headless React Scan of the open chat while the composer draft changes.
// React Scan has to patch React before the app module loads.
import { Document, Element, HTMLElement, IntersectionObserver, Node, SVGElement, Window } from "happy-dom";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";

const dom = new Window({ url: "http://localhost/" });
const g = globalThis;
function expose(key, value) {
  Object.defineProperty(g, key, { value, configurable: true, writable: true });
}
expose("Window", Window);
expose("Document", Document);
expose("HTMLElement", HTMLElement);
expose("Element", Element);
expose("Node", Node);
expose("SVGElement", SVGElement);
expose("IntersectionObserver", IntersectionObserver);
expose("window", dom);
expose("document", dom.document);
expose("navigator", dom.navigator);
expose("localStorage", dom.localStorage);
expose("getComputedStyle", dom.getComputedStyle.bind(dom));
expose("DocumentFragment", dom.DocumentFragment);
expose("requestAnimationFrame", (cb) => setTimeout(() => cb(Date.now()), 16));
expose("cancelAnimationFrame", (id) => clearTimeout(id));
expose("IS_REACT_ACT_ENVIRONMENT", false);
g.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
  define: { __APP_VERSION_LABEL__: JSON.stringify("scan") },
  resolve: {
    alias: {
      "@xterm/xterm": new URL("./xterm-stub.js", import.meta.url).pathname,
      "@xterm/addon-fit": new URL("./xterm-stub.js", import.meta.url).pathname,
    },
  },
  plugins: [
    react(),
    {
      name: "empty-css",
      enforce: "pre",
      resolveId(id) {
        if (id.includes(".css")) return "\0empty.css";
        return null;
      },
      load(id) {
        if (id === "\0empty.css") return "export default {}";
        return null;
      },
    },
  ],
});
const app = await vite.ssrLoadModule("/scripts/render-scan-entry.tsx");
const root = dom.document.createElement("div");
root.id = "root";
dom.document.body.appendChild(root);

const done = new Promise((resolve) => {
  g.__scanDone = resolve;
  setTimeout(resolve, 8000);
});
app.start(root);
await done;
const ranked = new Map(app.report());
const watch = [
  "App",
  "ChatColumn",
  "LiveTranscript",
  "ChatTranscript",
  "SettledTurn",
  "LiveTail",
  "ChatMarkdown",
  "ParsedMarkdown",
  "SessionComposer",
  "StreamComposerDock",
];
console.log("component renders while the draft changes 20 times");
console.log("name".padEnd(22), "renders".padStart(8), "self_ms".padStart(10), "no_commit".padStart(10));
for (const name of watch) {
  const row = ranked.get(name);
  if (!row) {
    console.log(name.padEnd(22), "0".padStart(8));
    continue;
  }
  console.log(
    name.padEnd(22),
    String(row.count).padStart(8),
    row.ms.toFixed(1).padStart(10),
    String(row.skippedCommit).padStart(10),
  );
}
console.log("--- top ---");
for (const [name, row] of app.report()) {
  if (row.count < 5) continue;
  console.log(name.padEnd(28), String(row.count).padStart(6), row.ms.toFixed(1).padStart(8));
}
dom.close();
process.exit(0);
