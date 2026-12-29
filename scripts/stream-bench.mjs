// Measures what a running conversation costs in Chrome.
// Usage: node scripts/stream-bench.mjs [projectRoot] [runs]
// Each scenario does a fixed amount of work under 4x CPU throttling, so two checkouts compare directly.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { build, preview } from "vite";

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = fs.realpathSync(path.resolve(process.argv[2] || here));
const runs = Number(process.argv[3] || 3);
const fixture = fs.readFileSync(path.join(here, "scripts/stream-bench-app.tsx"), "utf8");
// Another checkout is measured with this same fixture.
const sameFixture = { name: "fixture", enforce: "pre", load: (id) => (id.endsWith("/stream-bench-app.tsx") ? fixture : null) };

const page = path.join(root, "stream-bench.html");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-bench-"));
fs.writeFileSync(page, '<!doctype html><div id="root"></div><script type="module" src="/scripts/stream-bench-app.tsx"></script>');
const config = { root, configFile: path.join(root, "vite.config.ts"), logLevel: "error" };
try {
  // Production React, with names kept so renders can be counted.
  await build({ ...config, plugins: [sameFixture], build: { outDir, emptyOutDir: true, minify: false, rollupOptions: { input: page } } });
} finally {
  fs.rmSync(page);
}
const server = await preview({ ...config, build: { outDir }, preview: { port: 0, strictPort: false, host: "127.0.0.1" } });
const url = server.resolvedUrls.local[0] + "stream-bench.html";
const browser = await chromium.launch({ channel: "chrome" });

function installCounter() {
  const counts = { components: {}, total: 0, commits: 0 };
  window.__counts = counts;
  const nameOf = (f) => {
    const t = f.type;
    return (t && (t.displayName || t.name || t.type?.name || t.render?.name)) || "anonymous";
  };
  const visit = (fiber) => {
    for (let f = fiber; f; f = f.sibling) {
      if ((f.tag === 0 || f.tag === 11 || f.tag === 15) && (f.flags & 1)) {
        const name = nameOf(f).replace(/\$\d+$/, "");
        counts.components[name] = (counts.components[name] || 0) + 1;
        counts.total++;
      }
      if (f.child && (!f.alternate || f.alternate.child !== f.child)) visit(f.child);
    }
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    checkDCE() {},
    onScheduleFiberRoot() {},
    onPostCommitFiberRoot() {},
    onCommitFiberUnmount() {},
    onCommitFiberRoot(_id, r) {
      counts.commits++;
      visit(r.current.child);
    },
  };
}

const scenarios = [["Thinking", "prime", "think"], ["Reply", "primeAnswer", "answer"], ["Tool saves", "primeSave", "save"]];
const results = {};
for (let run = 0; run < runs; run++) {
  const tab = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  tab.on("pageerror", (e) => console.error("page error:", e.message));
  await tab.addInitScript(installCounter);
  await tab.goto(url);
  await tab.waitForSelector("[data-scroller], .overflow-y-auto");
  // Stand in for the follow-the-end behavior that MainView owns.
  await tab.evaluate(() => window.bench.follow());
  const cdp = await tab.context().newCDPSession(tab);
  await cdp.send("Performance.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  for (const [label, prime, go] of scenarios) {
    await tab.evaluate((p) => window.bench[p](), prime);
    await tab.waitForTimeout(800);
    await tab.evaluate(() => Object.assign(window.__counts, { components: {}, total: 0, commits: 0 }));
    const a = await read();
    await tab.evaluate((g) => window.bench[g](), go);
    const b = await read();
    const c = await tab.evaluate(() => window.__counts);
    assert.equal(await tab.evaluate((g) => window.bench.shown(g), go), true, `${label}: the newest output is not on screen`);
    const ms = (k) => (b[k] - a[k]) * 1000;
    (results[label] ||= []).push({
      ms: { "Main thread (ms)": ms("TaskDuration"), "Script (ms)": ms("ScriptDuration"), "Layout + style (ms)": ms("LayoutDuration") + ms("RecalcStyleDuration") },
      ...c,
    });
  }
  if (run === 0) {
    await tab.evaluate(() => window.bench.prime());
    const button = tab.locator(".thinking-tail").locator("..");
    await button.click();
    await tab.waitForTimeout(500);
    const height = await tab.evaluate(() => window.bench.openHeight());
    assert.ok(height > 100, `the thought did not expand (${height}px)`);
  }
  await tab.close();
}
const median = (xs) => xs.slice().sort((a, b) => a - b)[xs.length >> 1];
const out = {};
for (const [label, rows] of Object.entries(results)) {
  const r = rows.slice().sort((a, b) => a.ms["Main thread (ms)"] - b.ms["Main thread (ms)"])[rows.length >> 1];
  out[label] = {
    renders: r.total,
    commits: r.commits,
    ...Object.fromEntries(Object.keys(r.ms).map((k) => [k, Math.round(median(rows.map((x) => x.ms[k])))])),
    components: Object.fromEntries(Object.entries(r.components).sort((a, b) => b[1] - a[1]).slice(0, Number(process.env.BENCH_TOP || 12))),
  };
}
console.log(JSON.stringify(out, null, 1));
await browser.close();
server.httpServer.closeAllConnections?.();
server.httpServer.close();
fs.rmSync(outDir, { recursive: true, force: true });
process.exit(0);
