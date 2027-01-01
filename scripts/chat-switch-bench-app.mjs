// Runs inside the page after `installBackend({ expose: true })`. Fills several projects
// with long conversations and measures switching between them.
// Everything is plain and self-contained because Playwright serializes this function.
export function installSwitchBench({ latency = 4, gap = 300, macTimers = true, projectCount = 16, rowsPerProject = 24, scene = "" } = {}) {
  const B = window.benchBackend;
  const { ROOT, WS, MODEL, store, owners, handlers, stats, counts, prose, source, stamp } = B;

  // The macOS webview has no requestIdleCallback, so the app takes its timer path there.
  if (macTimers) {
    delete window.requestIdleCallback;
    delete window.cancelIdleCallback;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Resolves once the frame now being built has been painted. */
  const painted = () => new Promise((r) => requestAnimationFrame(() => { const ch = new MessageChannel(); ch.port1.onmessage = r; ch.port2.postMessage(0); }));

  const template = { ...store.get("chat-0") };
  store.clear();
  owners.clear();
  B.projects.length = 0;
  const names = ["billing", "search", "mobile", "infra"];
  for (let i = names.length; i < projectCount; i++) names.push(`service${i}`);
  for (const name of names) B.projects.push({ name, path: `${ROOT}/${name}` });

  const path = (c, i) => `src/${["api", "ledger", "ui"][(c + i) % 3]}/item${(c * 3 + i) % 14}.ts`;
  const reply = (c, t) =>
    `Finished step ${t}. ${prose(40)}\n\n## Changes\n\n` +
    Array.from({ length: 5 }, (_, i) => `- \`${path(c, t + i)}\` **${prose(3)}** ${prose(14)}`).join("\n") +
    `\n\n| Area | Before | After |\n| --- | --- | --- |\n| ${prose(2)} | 120 | 80 |\n| ${prose(2)} | 64 | 32 |\n| ${prose(2)} | 9 | 4 |\n\n` +
    `\`\`\`ts\n${source("fix", 12)}\`\`\`\n\n${prose(60)}\n\n${prose(40)} See \`${path(c, t + 1)}\`.`;
  const marker = (id) => `endof${id.replace(/[^a-z0-9]/g, "")}x`;
  const call = (c, t, r, k) => {
    const id = `h${t}-${r}-${k}`, p = path(c, t + r + k);
    const kind = (r + k) % 6;
    if (kind === 0 || kind === 3) return [{ id, name: "read_file", arguments: JSON.stringify({ path: p }) }, source("hist", 50)];
    if (kind === 1) return [{ id, name: "edit_file", arguments: JSON.stringify({ path: p, old_string: source("old", 10), new_string: source("new", 12) }) }, `Edited ${p}`];
    if (kind === 2) return [{ id, name: "grep", arguments: JSON.stringify({ pattern: "compute", path: "src" }) }, Array.from({ length: 30 }, (_, i) => `${path(c, i)}:${i}: total = total + compute${i}(${i});`).join("\n")];
    if (kind === 4) return [{ id, name: "run_command", arguments: JSON.stringify({ command: "npm test -- ledger", description: "Run ledger tests" }) }, Array.from({ length: 40 }, (_, i) => `ok ${i} - ${prose(6)}`).join("\n")];
    return [{ id, name: "glob", arguments: JSON.stringify({ pattern: "**/*.ts" }) }, Array.from({ length: 20 }, (_, i) => path(c, i)).join("\n")];
  };
  const bodies = new Map();
  const todoCall = () => {
    const todos = [{ id: "a", content: "One", status: "completed" }, { id: "b", content: "Two", status: "pending" }];
    return { id: "todo", name: "todo_write", arguments: JSON.stringify({ todos }) };
  };
  const withTodos = new Set();
  const addChat = (ws, id, i, shape) => {
    if (shape.todo) withTodos.add(id);
    const make = () => {
      const messages = [];
      const { turns, rounds } = shape;
      for (let t = 0; t < turns; t++) {
        messages.push({ role: "user", content: `Look at part ${t} of ${id} and ${prose(18)}.`, finishedAt: stamp(i) });
        if (shape.todo && t === turns - 1) {
          messages.push({ role: "assistant", content: "", model: MODEL, tool_calls: [todoCall()] });
          messages.push({ role: "tool", tool_call_id: "todo", content: "Updated 2 todos." });
        }
        for (let r = 0; r < rounds; r++) {
          const calls = [call(i, t, r, 0), call(i, t, r, 1)];
          messages.push({ role: "assistant", content: r % 6 === 0 ? `Checking \`${path(i, r)}\`. ${prose(20)}` : "", reasoning: prose(30), model: MODEL, tool_calls: calls.map((x) => x[0]) });
          for (const [tc, out] of calls) messages.push({ role: "tool", tool_call_id: tc.id, content: out });
        }
        const end = t === turns - 1 ? `\n\n${marker(id)}` : "";
        messages.push({ role: "assistant", content: reply(i, t) + end, reasoning: prose(40), model: MODEL, durationMs: 12000, finishedAt: stamp(i) });
      }
      return messages;
    };
    store.set(id, { ...template, id, title: `Task ${id}: ${prose(3)}`, created_at: stamp(i + 1000), updated_at: stamp(i), sort_order: i, preview: prose(12), messages: [] });
    owners.set(id, ws);
    bodies.set(id, make);
  };
  const body = (id) => {
    const c = store.get(id);
    const make = bodies.get(id);
    if (make) { c.messages = make(); bodies.delete(id); }
    return c;
  };
  // A typical chat is a few turns of many tool calls. `talk` is many short turns.
  const typical = { turns: 8, rounds: 14 };
  const talk = { turns: 30, rounds: 2 };
  const startup = scene.startsWith("startup");
  if (scene === "startup-projects") localStorage.setItem("twanagent.sidebarList", "projects");
  // Chats nobody opens only fill the sidebar while switching is measured.
  const filler = startup ? { turns: 3, rounds: 6 } : { turns: 1, rounds: 0 };
  names.forEach((name, k) => {
    const ws = `${ROOT}/${name}`;
    for (let i = 0; i < rowsPerProject; i++) {
      const shape = k < 4 && i < 8 && !startup ? typical : { ...filler, todo: i % 5 === 1 };
      addChat(ws, k === 0 ? `chat-${i}` : `${name}-${i}`, i * names.length + k, shape);
    }
    if (k === 0) for (let i = 0; i < 4; i++) addChat(ws, `${name}-talk${i}`, 900 + i, startup ? filler : talk);
  });
  localStorage.setItem("twanagent.conversation", JSON.stringify({ [WS]: "chat-0", [`${ROOT}/infra`]: "infra-5", [`${ROOT}/mobile`]: "mobile-5" }));

  const skills = Array.from({ length: 20 }, (_, i) => ({ path: `~/.grok/skills/skill${i}/SKILL.md`, read_path: `/home/.grok/skills/skill${i}/SKILL.md`, home: true, origin: "user" }));
  handlers.list_skill_files = () => skills;
  const skillText = new Map(skills.map((s, i) => [s.read_path, JSON.stringify(`---\nname: skill${i}\ndescription: ${prose(20)}\n---\n\n# Skill\n\n${prose(300)}\n`)]));
  handlers.read_user_skill = () => "";
  handlers.conversation_todos = ({ ids }) => Object.fromEntries(ids.filter((id) => withTodos.has(id)).map((id) => [id, [todoCall()]]));
  handlers.skill_states = () => skills.map((_, i) => ({ name: `skill${i}`, enabled: true }));

  // Replies are encoded ahead of time, so only decoding them costs the page.
  const encoded = new Map();
  const encode = (id, tail) => {
    const key = `${id}:${tail || 0}`;
    let json = encoded.get(key);
    if (!json) {
      const c = body(id);
      json = JSON.stringify(tail ? { ...c, messages: c.messages.slice(-tail) } : c);
      encoded.set(key, json);
    }
    return json;
  };
  let reads = { full: 0, tail: 0, bytes: 0 };
  let delay = latency;
  window.__TAURI_INTERNALS__.invoke = async (cmd, args = {}) => {
    stats.calls[cmd] = (stats.calls[cmd] || 0) + 1;
    const h = handlers[cmd];
    if (!h) {
      stats.unknown[cmd] = (stats.unknown[cmd] || 0) + 1;
      if (cmd.startsWith("plugin:")) return null;
      throw `not mocked: ${cmd}`;
    }
    let json;
    let wait = delay;
    if (cmd === "get_conversation" && !args.headOnly && store.has(args.id) && owners.get(args.id) === args.workspace) {
      json = encode(args.id, args.tailMessages);
      reads[args.tailMessages ? "tail" : "full"]++;
      reads.bytes += json.length;
      // Reading and encoding on the native side grows with the transcript.
      wait += json.length / 40000;
    } else if (cmd === "read_user_skill") json = skillText.get(args.path) || '""';
    else {
      if (cmd === "get_conversation" && args.headOnly) {
        const c = store.get(args.id);
        if (!c) throw "conversation not found";
        json = JSON.stringify({ ...c, messages: [] });
      } else json = JSON.stringify(h(JSON.parse(JSON.stringify(args))) ?? null);
    }
    if (wait > 0) await sleep(wait);
    else await null;
    return JSON.parse(json);
  };

  const model = () => window.bench.model();
  const scroller = () => document.querySelector(".chat-scroll");
  const shown = (id) => {
    const el = scroller();
    if (!el || model().activeId !== id) return false;
    const turns = el.querySelectorAll("[data-chat-turn]");
    const last = turns[turns.length - 1];
    return !!last && last.textContent.includes(marker(id));
  };
  const until = async (test, what, ms = 15000) => {
    const end = performance.now() + ms;
    while (!test()) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}; active=${model()?.activeId} opening=${model()?.openingId}`);
      await sleep(20);
    }
  };

  // A timer that should fire every 10ms. How late it fires is how long input would have waited.
  let stalls = [], watching = false, probe = 0;
  const watch = () => {
    const due = performance.now() + 10;
    probe = setTimeout(() => {
      if (!watching) return;
      stalls.push(Math.max(0, performance.now() - due));
      watch();
    }, 10);
  };

  // A real click listener, so React schedules the update as it does for a click.
  const button = document.createElement("button");
  let action = null;
  button.addEventListener("click", () => action());
  const click = (fn) => { action = fn; button.dispatchEvent(new MouseEvent("click", { bubbles: true })); };

  const open = (id) => () => void model().openSidebarChat(owners.get(id), id);

  async function switchTo(id, act = open(id)) {
    const t0 = performance.now();
    click(act);
    const handler = performance.now() - t0;
    let selected = 0;
    for (;;) {
      await painted();
      const now = performance.now() - t0;
      if (!selected && model().activeId === id) selected = now;
      if (shown(id)) return { handler, selected, content: now };
      if (now > 15000) throw new Error(`timed out waiting for ${id}; active=${model().activeId} opening=${model().openingId} ws=${model().workspace}`);
    }
  }

  const begin = () => {
    stats.calls = {};
    reads = { full: 0, tail: 0, bytes: 0 };
    counts.components = {}; counts.total = 0; counts.commits = 0;
    stalls = []; watching = true;
    watch();
    window.bench.counting = true;
  };
  const finish = async (rows) => {
    await sleep(700);
    watching = false;
    clearTimeout(probe);
    window.bench.counting = false;
    const avg = (k) => (rows.length ? rows.reduce((s, r) => s + r[k], 0) / rows.length : 0);
    return {
      switches: rows.length,
      selected: avg("selected"),
      content: avg("content"),
      worst: Math.max(0, ...rows.map((r) => r.content)),
      handler: avg("handler"),
      blocking: stalls.reduce((s, d) => s + Math.max(0, d - 30), 0),
      longest: Math.max(0, ...stalls),
      renders: counts.total,
      commits: counts.commits,
      calls: Object.values(stats.calls).reduce((a, b) => a + b, 0),
      fullReads: reads.full,
      tailReads: reads.tail,
      kb: reads.bytes / 1024,
      components: counts.components,
      callList: stats.calls,
    };
  };

  const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  const forth = (a, b, n = 8) => range(n, (i) => (i % 2 ? a : b));
  const scenes = {
    startup: { warm: [], run: ["chat-0"] },
    "startup-projects": { warm: [], run: ["chat-0"] },
    "same-cold": { warm: [], run: range(6, (i) => `chat-${i + 1}`) },
    "same-warm": { warm: ["chat-1", "chat-0"], run: forth("chat-0", "chat-1") },
    "cross-cold": { warm: [], run: ["search-1", "mobile-1", "infra-1", "search-2", "mobile-2", "chat-1"] },
    "cross-warm": { warm: ["search-1", "chat-0"], run: forth("chat-0", "search-1") },
    "talk-cold": { warm: [], run: range(4, (i) => `billing-talk${i}`) },
    "talk-warm": { warm: ["billing-talk0", "billing-talk1"], run: forth("billing-talk1", "billing-talk0") },
    "project-cold": { warm: [], run: ["infra-5", "mobile-5"], project: true },
    "project-warm": { warm: ["infra-5", "chat-0"], run: forth("chat-0", "infra-5"), project: true },
    burst: { warm: ["chat-1", "chat-2", "search-1", "search-2", "chat-0"], burst: ["chat-1", "search-1", "chat-2", "search-2", "chat-1", "search-1", "chat-2"], run: ["search-2"] },
    "slow-cold": { warm: [], run: ["chat-1", "search-1"], latency: 120 },
  };

  window.switchBench = {
    scenes: Object.keys(scenes),
    async ready(scene) {
      const s = scenes[scene];
      if (startup) return;
      for (const id of new Set(["chat-0", ...s.warm, ...(s.burst || []), ...s.run])) { encode(id); encode(id, 48); }
      await until(() => model() && shown("chat-0"), "the app");
      await sleep(1800);
      for (const id of s.warm) { await switchTo(id); await sleep(700); }
      if (s.latency) delay = s.latency;
      await sleep(500);
    },
    async run(scene) {
      const s = scenes[scene];
      if (startup) {
        // Timed from navigation. The counts include everything since the page opened.
        stalls = []; watching = true; watch();
        window.bench.counting = true;
        let selected = 0;
        for (;;) {
          await painted();
          const now = performance.now();
          if (!selected && model()?.activeId === "chat-0") selected = now;
          if (model() && shown("chat-0")) {
            await sleep(2500);
            return finish([{ handler: 0, selected, content: now }]);
          }
          if (now > 30000) throw new Error("timed out waiting for startup");
        }
      }
      begin();
      const rows = [];
      // Clicks arrive on a fixed schedule, as from a mouse, however busy the page is.
      const t0 = performance.now();
      const burst = s.burst || [];
      for (let i = 0; i < burst.length; i++) {
        await sleep(Math.max(0, t0 + i * 60 - performance.now()));
        click(open(burst[i]));
      }
      if (burst.length) await sleep(Math.max(0, t0 + burst.length * 60 - performance.now()));
      const late = burst.length ? performance.now() - t0 : 0;
      for (const id of s.run) {
        const row = await switchTo(id, s.project ? () => model().openProjectFromSidebar(owners.get(id)) : open(id));
        // A burst is timed from its first click.
        rows.push({ ...row, selected: row.selected + late, content: row.content + late });
        await sleep(gap);
      }
      const out = await finish(rows);
      const last = s.run[s.run.length - 1];
      if (!shown(last)) throw new Error(`${scene}: ${last} left the screen`);
      return out;
    },
  };
}
