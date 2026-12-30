// Measures what the whole app costs while several conversations run at once and change files.
// Usage: node scripts/multi-chat-bench.mjs [projectRoot] [runs]
// BENCH_SCENES=chat,split,editor  BENCH_CHATS=6  BENCH_CPU=2  BENCH_TOP=12
// BENCH_DIST=dir keeps the build there. BENCH_PROFILE=dir writes CPU profiles.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { build, preview } from "vite";
import { installBackend } from "./multi-chat-bench-app.mjs";

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = fs.realpathSync(path.resolve(process.argv[2] || here));
const runs = Number(process.argv[3] || 3);
const env = process.env;
const scenes = (env.BENCH_SCENES || "chat,split,editor").split(",");
const chats = Number(env.BENCH_CHATS || 6);
const cpu = Number(env.BENCH_CPU || 2);
const config = { root, configFile: path.join(root, "vite.config.ts"), logLevel: "error" };
const outDir = env.BENCH_DIST || fs.mkdtempSync(path.join(os.tmpdir(), "multi-chat-bench-"));
if (!fs.existsSync(path.join(outDir, "index.html"))) {
  // Production React, with names kept so renders can be counted.
  await build({ ...config, build: { outDir, emptyOutDir: true, minify: false } });
}
const server = await preview({ ...config, build: { outDir }, preview: { port: 0, strictPort: false, host: "127.0.0.1" } });
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ channel: "chrome" });

// What must be on screen once every turn has finished.
const expect = {
  chat: ["marker0tail", "new_5_3.ts"],
  split: ["marker0tail", "marker1tail", "new_5_3.ts"],
  editor: ["* 1477;", "new_5_3.ts"],
};

const results = {};
try {
  for (let run = 0; run < runs; run++) {
    for (const scene of scenes) {
      const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
      const tab = await context.newPage();
      tab.on("pageerror", (e) => console.error("page error:", e.message));
      if (env.BENCH_DEBUG) tab.on("console", (m) => console.error(m.type(), m.text()));
      await tab.addInitScript(installBackend, { chats });
      await tab.goto(url);
      try {
        await tab.evaluate(() => window.bench.ready());
        await tab.evaluate((s) => window.bench.setup(s), scene);
      } catch (e) {
        console.error(await tab.evaluate(() => window.bench.stats));
        if (env.BENCH_SHOT) await tab.screenshot({ path: `${env.BENCH_SHOT}-${scene}.png` });
        throw e;
      }
      // The first tree scan happens 1.5s after opening.
      await tab.waitForTimeout(2500);
      await tab.evaluate(() => window.bench.start());
      await tab.waitForTimeout(500);
      const cdp = await context.newCDPSession(tab);
      await cdp.send("Performance.enable");
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      if (env.BENCH_PROFILE) {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
        await cdp.send("Profiler.start");
      }
      const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
      const a = await read();
      const c = await tab.evaluate(() => window.bench.play());
      const b = await read();
      if (env.BENCH_PROFILE) {
        const { profile } = await cdp.send("Profiler.stop");
        fs.mkdirSync(env.BENCH_PROFILE, { recursive: true });
        fs.writeFileSync(path.join(env.BENCH_PROFILE, `${scene}.cpuprofile`), JSON.stringify(profile));
      }
      if (env.BENCH_SHOT) await tab.screenshot({ path: `${env.BENCH_SHOT}-${scene}.png` });
      if (env.BENCH_DEBUG) console.error(await tab.evaluate(() => window.bench.stats.unknown));
      assert.equal(await tab.evaluate(() => window.bench.idle()), true, `${scene}: a turn is still running`);
      for (const text of expect[scene]) {
        if (chats < 6 && text.includes("new_5")) continue;
        assert.equal(await tab.evaluate((t) => window.bench.shown(t), text), true, `${scene}: ${text} is not on screen`);
      }
      const ms = (k) => (b[k] - a[k]) * 1000;
      (results[scene] ||= []).push({
        ms: { "Main thread (ms)": ms("TaskDuration"), "Script (ms)": ms("ScriptDuration"), "Layout + style (ms)": ms("LayoutDuration") + ms("RecalcStyleDuration") },
        ...c,
      });
      await context.close();
    }
  }
  const median = (xs) => xs.slice().sort((x, y) => x - y)[xs.length >> 1];
  const out = {};
  for (const [scene, rows] of Object.entries(results)) {
    const r = rows.slice().sort((x, y) => x.ms["Main thread (ms)"] - y.ms["Main thread (ms)"])[rows.length >> 1];
    out[scene] = {
      renders: r.total,
      commits: r.commits,
      events: r.events,
      "Backend calls": Object.values(r.calls).reduce((x, y) => x + y, 0),
      ...Object.fromEntries(Object.keys(r.ms).map((k) => [k, Math.round(median(rows.map((x) => x.ms[k])))])),
      components: Object.fromEntries(Object.entries(r.components).sort((x, y) => y[1] - x[1]).slice(0, Number(env.BENCH_TOP || 12))),
      ...(env.BENCH_CALLS ? { calls: r.calls } : {}),
    };
  }
  console.log(JSON.stringify(out, null, 1));
} finally {
  await browser.close();
  server.httpServer.closeAllConnections?.();
  server.httpServer.close();
  if (!env.BENCH_DIST) fs.rmSync(outDir, { recursive: true, force: true });
}
process.exit(0);
