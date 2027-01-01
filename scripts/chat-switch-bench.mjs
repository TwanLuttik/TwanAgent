// Measures switching between conversations, inside one project and across projects.
// Usage: node scripts/chat-switch-bench.mjs [projectRoot] [runs]
//        BENCH_BASE=<other checkout> node scripts/chat-switch-bench.mjs   compares that checkout with this one
// BENCH_SCENES=same-cold,same-warm,cross-cold,...  BENCH_CPU=4  BENCH_TOP=0  BENCH_CALLS=1  BENCH_JSON=file
// BENCH_DIST=dir keeps the build there. BENCH_PROFILE=dir writes CPU profiles.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { build, preview } from "vite";
import { installBackend } from "./multi-chat-bench-app.mjs";
import { installSwitchBench } from "./chat-switch-bench-app.mjs";

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const root = fs.realpathSync(path.resolve(process.argv[2] || here));
const runs = Number(process.argv[3] || 3);
const env = process.env;
const cpu = Number(env.BENCH_CPU || 4);
const top = Number(env.BENCH_TOP || 0);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "chat-switch-bench-"));

async function serve(dir, name) {
  const config = { root: dir, configFile: path.join(dir, "vite.config.ts"), logLevel: "error" };
  const outDir = env.BENCH_DIST ? path.join(env.BENCH_DIST, name) : path.join(temp, name);
  if (!fs.existsSync(path.join(outDir, "index.html"))) {
    // Production React. Names are kept only when renders are listed.
    await build({ ...config, build: { outDir, emptyOutDir: true, minify: !top } });
  }
  const server = await preview({ ...config, build: { outDir }, preview: { port: 0, strictPort: false, host: "127.0.0.1" } });
  return { name, server, url: server.resolvedUrls.local[0], results: {} };
}

const sides = [];
if (env.BENCH_BASE) sides.push(await serve(fs.realpathSync(env.BENCH_BASE), "before"));
sides.push(await serve(root, env.BENCH_BASE ? "after" : "result"));
const browser = await chromium.launch({ channel: "chrome" });

async function page(side, scene = "") {
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const tab = await context.newPage();
  tab.on("pageerror", (e) => console.error("page error:", e.message));
  if (env.BENCH_DEBUG) tab.on("console", (m) => console.error(m.type(), m.text()));
  await tab.addInitScript(installBackend, { expose: true });
  await tab.addInitScript(installSwitchBench, { macTimers: env.BENCH_IDLE !== "1", scene });
  const cdp = await context.newCDPSession(tab);
  await cdp.send("Performance.enable");
  if (scene.startsWith("startup")) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  await tab.goto(side.url);
  return { context, tab, cdp };
}

try {
  const probe = await page(sides[0]);
  const scenes = env.BENCH_SCENES ? env.BENCH_SCENES.split(",") : await probe.tab.evaluate(() => window.switchBench.scenes);
  await probe.context.close();
  for (let run = 0; run < runs; run++) {
    for (const scene of scenes) {
      // Alternate which side goes first, so drift in the machine hits both.
      for (const side of run % 2 ? sides.slice().reverse() : sides) {
        // A scene that never showed its transcript will not on the next run either.
        if (side.results[scene]?.[0]?.failed) continue;
        const { context, tab, cdp } = await page(side, scene);
        try {
          await tab.evaluate((s) => window.switchBench.ready(s), scene);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
          if (env.BENCH_PROFILE) {
            await cdp.send("Profiler.enable");
            await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
            await cdp.send("Profiler.start");
          }
          const read = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
          const a = scene.startsWith("startup") ? new Proxy({}, { get: () => 0 }) : await read();
          const r = await tab.evaluate((s) => window.switchBench.run(s), scene);
          const b = await read();
          if (env.BENCH_PROFILE) {
            const { profile } = await cdp.send("Profiler.stop");
            fs.mkdirSync(env.BENCH_PROFILE, { recursive: true });
            fs.writeFileSync(path.join(env.BENCH_PROFILE, `${side.name}-${scene}.cpuprofile`), JSON.stringify(profile));
          }
          if (env.BENCH_DEBUG) console.error(await tab.evaluate(() => window.bench.stats.unknown));
          const ms = (k) => (b[k] - a[k]) * 1000;
          (side.results[scene] ||= []).push({ ...r, main: ms("TaskDuration"), script: ms("ScriptDuration"), layout: ms("LayoutDuration") + ms("RecalcStyleDuration") });
        } catch (e) {
          console.error(`${side.name} ${scene}: ${e.message}`);
          if (env.BENCH_SHOT) await tab.screenshot({ path: `${env.BENCH_SHOT}-${side.name}-${scene}.png` });
          (side.results[scene] ||= []).push({ failed: e.message });
          if (side.name !== "before") process.exitCode = 1;
        }
        await context.close();
      }
    }
  }
  const median = (xs) => xs.slice().sort((x, y) => x - y)[xs.length >> 1];
  const metrics = {
    selected: "Selection shown (ms)",
    content: "Transcript shown (ms)",
    worst: "Slowest switch (ms)",
    blocking: "Blocked time (ms)",
    longest: "Longest stall (ms)",
    main: "Main thread (ms)",
    script: "Script (ms)",
    layout: "Layout + style (ms)",
    renders: "Component renders",
    calls: "Backend calls",
    fullReads: "Full transcript reads",
    kb: "Transcript KB read",
  };
  const summary = {};
  for (const side of sides) {
    summary[side.name] = {};
    for (const [scene, all] of Object.entries(side.results)) {
      const rows = all.filter((r) => !r.failed);
      if (!rows.length) { summary[side.name][scene] = { failed: all[0].failed }; continue; }
      const out = Object.fromEntries(Object.keys(metrics).map((k) => [k, Math.round(median(rows.map((r) => r[k])))]));
      const mid = rows.slice().sort((x, y) => x.main - y.main)[rows.length >> 1];
      if (top) out.components = Object.fromEntries(Object.entries(mid.components).sort((x, y) => y[1] - x[1]).slice(0, top));
      if (env.BENCH_CALLS) out.callList = mid.callList;
      if (rows.length < all.length) out.failures = all.length - rows.length;
      summary[side.name][scene] = out;
    }
  }
  if (env.BENCH_JSON) fs.writeFileSync(env.BENCH_JSON, JSON.stringify(summary, null, 1));
  for (const scene of scenes) {
    console.log(`\n${scene}`);
    const cols = sides.map((s) => summary[s.name][scene]);
    const failed = cols.some((c) => c.failed);
    cols.forEach((c, i) => { if (c.failed) console.log(`  ${sides[i].name} failed: ${c.failed.split("\n")[0]}`); });
    if (cols.every((c) => c.failed)) continue;
    if (cols.length === 2) console.log(`  ${"".padEnd(24)}${"before".padStart(9)}${"after".padStart(9)}${"change".padStart(9)}`);
    for (const [k, label] of Object.entries(metrics)) {
      let line = `  ${label.padEnd(24)}${cols.map((c) => String(c.failed ? "-" : c[k]).padStart(9)).join("")}`;
      if (cols.length === 2 && !failed && cols[0][k]) {
        const d = Math.round(((cols[1][k] - cols[0][k]) / cols[0][k]) * 100);
        line += `${d > 0 ? "+" : ""}${d}%`.padStart(9);
      }
      console.log(line);
    }
    for (const c of cols) {
      if (c.components) console.log(" ", JSON.stringify(c.components));
      if (c.callList) console.log(" ", JSON.stringify(c.callList));
    }
  }
} finally {
  await browser.close();
  for (const s of sides) {
    s.server.httpServer.closeAllConnections?.();
    s.server.httpServer.close();
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
process.exit(process.exitCode || 0);
