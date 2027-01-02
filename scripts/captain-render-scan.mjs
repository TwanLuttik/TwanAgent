// Headless React Scan of the captain views and the sidebar, inside the real main screen.
// Usage: node scripts/captain-render-scan.mjs [label] [runs]
//   node scripts/captain-render-scan.mjs baseline 5
//   node scripts/captain-render-scan.mjs after 5        compares with baseline when that exists
// SCAN_ONLY=a,b limits scenarios. SCAN_TOP=n lists the n busiest components. SCAN_DEBUG=1 shows app errors.
// SCAN_COMPARE=label picks what to compare with. Results go to scripts/captain-render-scan-results/<label>.json.
// Timers and Date run on a virtual clock, so every run sees the same steps and ticks.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const outDir = path.join(here, "captain-render-scan-results");
const env = process.env;

if (env.SCAN_WORKER) await worker();
else await main();
process.exit(process.exitCode || 0);

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function round1(x) {
  return Math.round(x * 10) / 10;
}

function once() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-deprecation", self], { env: { ...env, SCAN_WORKER: "1", TZ: "UTC" }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    let result = null;
    child.on("message", (m) => (result = m));
    child.on("exit", (code) => (code === 0 && result ? resolve(result) : reject(new Error(`run failed (${code})`))));
  });
}

async function main() {
  const label = process.argv[2] || "latest";
  const runs = Number(process.argv[3] || 5);
  const all = [];
  for (let i = 0; i < runs; i++) {
    const t = Date.now();
    all.push(await once());
    console.error(`run ${i + 1}/${runs} done in ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }
  const scenarios = {};
  for (const name of Object.keys(all[0])) {
    const rows = all.map((r) => r[name]);
    const pick = (region, k) => median(rows.map((r) => r.regions[region]?.[k] ?? 0));
    const scoped = (k) => median(rows.map((r) => (r.regions.captain?.[k] ?? 0) + (r.regions.sidebar?.[k] ?? 0)));
    const mid = rows.slice().sort((a, b) => sum(a, "ms") - sum(b, "ms"))[rows.length >> 1];
    scenarios[name] = {
      renders: scoped("count"),
      ms: round1(scoped("ms")),
      captain: { renders: pick("captain", "count"), ms: round1(pick("captain", "ms")) },
      sidebar: { renders: pick("sidebar", "count"), ms: round1(pick("sidebar", "ms")) },
      rest: { renders: pick("other", "count"), ms: round1(pick("other", "ms")) },
      commits: median(rows.map((r) => r.commits)),
      samples: rows.map((r) => ({ renders: sum(r, "count"), ms: round1(sum(r, "ms")) })),
      components: Object.fromEntries(
        Object.entries(mid.components)
          .sort((a, b) => b[1].count - a[1].count)
          .map(([k, v]) => [k, { renders: v.count, ms: round1(v.ms) }]),
      ),
    };
  }
  const list = Object.values(scenarios);
  const total = { renders: list.reduce((s, r) => s + r.renders, 0), ms: round1(list.reduce((s, r) => s + r.ms, 0)) };
  const result = { label, runs, total, scenarios };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify(result, null, 1) + "\n");

  const against = env.SCAN_COMPARE || "baseline";
  const file = path.join(outDir, `${against}.json`);
  const before = against !== label && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const pct = (a, b) => (a ? `${b > a ? "+" : ""}${Math.round(((b - a) / a) * 100)}%` : "-");
  const line = (name, a, b) =>
    before
      ? [name.padEnd(17), String(a?.renders ?? "-").padStart(8), String(b.renders).padStart(8), pct(a?.renders, b.renders).padStart(7), String(a?.ms ?? "-").padStart(10), String(b.ms).padStart(10), pct(a?.ms, b.ms).padStart(7)].join(" ")
      : [name.padEnd(17), String(b.renders).padStart(8), String(b.ms).padStart(10), b.captain ? `  captain ${b.captain.renders}  sidebar ${b.sidebar.renders}  rest ${b.rest.renders}` : ""].join(" ");
  console.log(before ? `${"scenario".padEnd(17)} ${"renders".padStart(8)} ${"after".padStart(8)} ${"change".padStart(7)} ${"ms".padStart(10)} ${"after".padStart(10)} ${"change".padStart(7)}` : `${"scenario".padEnd(17)} ${"renders".padStart(8)} ${"ms".padStart(10)}`);
  for (const [name, row] of Object.entries(scenarios)) console.log(line(name, before?.scenarios[name], row));
  console.log(line("total", before?.total, total));
  console.log(`median of ${runs} run(s); saved to scripts/captain-render-scan-results/${label}.json`);
  const top = Number(env.SCAN_TOP || 0);
  if (top) {
    for (const [name, row] of Object.entries(scenarios)) {
      console.log(`\n${name} (captain ${row.captain.renders}/${row.captain.ms}ms, sidebar ${row.sidebar.renders}/${row.sidebar.ms}ms, commits ${row.commits})`);
      const by = Object.entries(row.components).sort((a, b) => b[1].ms - a[1].ms).slice(0, top);
      for (const [k, v] of by) console.log(`  ${k.padEnd(40)} ${String(v.renders).padStart(6)} ${String(v.ms).padStart(8)}`);
    }
  }
}

function sum(r, k) {
  return (r.regions.captain?.[k] ?? 0) + (r.regions.sidebar?.[k] ?? 0);
}

async function worker() {
  await import("./register-json-loader.mjs");
  const { Window } = await import("happy-dom");
  const react = (await import("@vitejs/plugin-react")).default;
  const { createServer } = await import("vite");

  const dom = new Window({ url: "http://localhost/", width: 1500, height: 900 });
  const g = globalThis;
  const expose = (key, value) => Object.defineProperty(g, key, { value, configurable: true, writable: true });
  const keep = new Set(["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "queueMicrotask", "performance", "console", "fetch", "Request", "Response", "Headers", "URL", "URLSearchParams", "AbortController", "AbortSignal", "TextEncoder", "TextDecoder", "structuredClone", "atob", "btoa", "crypto", "process", "Buffer", "MessageChannel", "MessagePort", "BroadcastChannel", "Blob", "File", "FormData", "WebSocket", "CompressionStream", "DecompressionStream", "ReadableStream", "WritableStream", "TransformStream", "TextEncoderStream", "TextDecoderStream"]);
  for (let o = dom; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (keep.has(key) || !/^[A-Z]/.test(key)) continue;
      if (key in g && !/Event/.test(key)) continue;
      const value = dom[key];
      if (typeof value === "function") expose(key, value);
    }
  }
  expose("window", dom);
  expose("self", dom);
  expose("document", dom.document);
  expose("navigator", dom.navigator);
  expose("location", dom.location);
  expose("localStorage", dom.localStorage);
  expose("sessionStorage", dom.sessionStorage);
  expose("getComputedStyle", dom.getComputedStyle.bind(dom));
  expose("matchMedia", dom.matchMedia.bind(dom));
  expose("IS_REACT_ACT_ENVIRONMENT", false);
  expose("innerWidth", 1500);
  expose("innerHeight", 900);
  expose("devicePixelRatio", 1);
  for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) expose(key, dom[key].bind(dom));
  expose("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // Every card counts as near the screen.
  expose("IntersectionObserver", class {
    constructor(cb) { this.cb = cb; this.on = true; }
    observe(target) {
      queueMicrotask(() => {
        if (!this.on) return;
        const rect = target.getBoundingClientRect();
        this.cb([{ target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: rect, intersectionRect: rect, rootBounds: rect, time: 0 }], this);
      });
    }
    unobserve() {}
    disconnect() { this.on = false; }
    takeRecords() { return []; }
  });
  dom.ResizeObserver = g.ResizeObserver;
  dom.IntersectionObserver = g.IntersectionObserver;
  dom.document.hasFocus = () => true;
  dom.HTMLCanvasElement.prototype.getContext = () => null;

  const vite = await createServer({
    root: path.dirname(here),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
    define: { __APP_VERSION_LABEL__: JSON.stringify("scan") },
    resolve: { alias: { "@xterm/xterm": path.join(here, "xterm-stub.js"), "@xterm/addon-fit": path.join(here, "xterm-stub.js") } },
    plugins: [
      react(),
      {
        name: "empty-css",
        enforce: "pre",
        resolveId: (id) => (id.includes(".css") ? "\0empty.css" : null),
        load: (id) => (id === "\0empty.css" ? "export default {}" : null),
      },
    ],
  });

  // Virtual clock.
  const EPOCH = Date.UTC(2026, 2, 11, 14, 0, 0);
  let now = 0;
  let seq = 1;
  const timers = new Map();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length) super(...args); else super(EPOCH + now); }
    static now() { return EPOCH + now; }
  }
  const addTimer = (fn, ms, args, repeat) => {
    const id = seq++;
    const delay = Math.max(repeat ? 1 : 0, Number(ms) || 0);
    timers.set(id, { fn, args, at: now + delay, every: repeat ? delay : 0 });
    return id;
  };
  const clock = {
    setTimeout: (fn, ms, ...args) => addTimer(fn, ms, args, false),
    clearTimeout: (id) => void timers.delete(Number(id)),
    setInterval: (fn, ms, ...args) => addTimer(fn, ms, args, true),
    clearInterval: (id) => void timers.delete(Number(id)),
    requestAnimationFrame: (fn) => addTimer(() => fn(now), 16, [], false),
    cancelAnimationFrame: (id) => void timers.delete(Number(id)),
  };
  const tick = () => new Promise((r) => setImmediate(r));
  const flush = async (n = 4) => { for (let i = 0; i < n; i++) await tick(); };
  const errors = [];
  const fail = (e) => { if (e?.name === "AbortError") return; errors.push(e); if (env.SCAN_DEBUG) process.stderr.write(`${e?.message || ""} ${e?.stack || e}\n`); };
  const advance = async (ms) => {
    const end = now + ms;
    await flush();
    let guard = 0;
    for (;;) {
      let nextId = 0, next = null;
      for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next.at)) { next = t; nextId = id; }
      if (!next) break;
      if (++guard > 200000) throw new Error("timer loop");
      now = Math.max(now, next.at);
      if (next.every) next.at = now + next.every; else timers.delete(nextId);
      try { next.fn(...next.args); } catch (e) { fail(e); }
      await flush(2);
    }
    now = end;
    await flush();
  };

  // React Scan and React's scheduler keep real timers; the app gets the virtual clock.
  const scanner = await vite.ssrLoadModule("/scripts/captain-render-scan-entry.tsx");
  for (const [k, v] of Object.entries(clock)) { expose(k, v); dom[k] = v; }
  expose("Date", FakeDate);
  dom.Date = FakeDate;
  delete dom.requestIdleCallback;
  delete dom.cancelIdleCallback;
  expose("requestIdleCallback", undefined);
  expose("cancelIdleCallback", undefined);
  g.__advance = advance;

  const { installBackend } = await import("./multi-chat-bench-app.mjs");
  const { installCaptains } = await import("./captain-render-scan-backend.mjs");
  const hook = g.__REACT_DEVTOOLS_GLOBAL_HOOK__ || dom.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  installBackend({ expose: true });
  // Keep React Scan's hook and let the backend's model lookup ride along.
  const mine = dom.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook) throw new Error("React Scan did not install its hook");
  const commit = hook.onCommitFiberRoot;
  hook.onCommitFiberRoot = function (id, root, ...rest) { mine.onCommitFiberRoot(id, root); return commit?.call(this, id, root, ...rest); };
  g.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  dom.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
  g.bench = dom.bench;
  g.isTauri = true;
  g.__captainBench = installCaptains();

  process.on("unhandledRejection", fail);
  process.on("uncaughtException", (e) => { process.stderr.write(`${e?.message || ""} ${e?.stack || e}\n`); process.exit(1); });
  if (!env.SCAN_DEBUG) { console.error = (...a) => errors.push(a[0]); console.warn = () => {}; console.log = () => {}; console.info = () => {}; console.debug = () => {}; }

  const app = await scanner.loadApp();
  const root = dom.document.createElement("div");
  root.id = "app";
  dom.document.body.appendChild(root);
  const out = {};
  try {
    await app.mount(root);
    if (env.SCAN_DEBUG) {
      process.stderr.write(`unknown: ${JSON.stringify(g.bench.stats.unknown)}\n${dom.document.body.textContent.slice(0, 3000)}\n`);
    }
    const only = env.SCAN_ONLY ? env.SCAN_ONLY.split(",") : null;
    for (const [name, s] of Object.entries(app.scenarios)) {
      if (only && !only.includes(name)) continue;
      await s.setup?.();
      scanner.begin();
      await s.run();
      out[name] = scanner.end();
      if (env.SCAN_TRACE) process.stderr.write(`\n## ${name}\n${out[name].frames.join("\n")}\n`);
      await s.after?.();
      await advance(500);
    }
  } catch (e) {
    process.stderr.write(`${e?.message || ""} ${e?.stack || e}\nunknown: ${JSON.stringify(g.bench.stats.unknown)}\n${errors.slice(0, 5).map(String).join("\n")}\n`);
    process.exit(1);
  }
  await new Promise((r) => process.send(out, r));
}
