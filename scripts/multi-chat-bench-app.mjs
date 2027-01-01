// Runs inside the page before the app loads. Stands in for the Tauri backend:
// a project with chats and files, and turns that stream, read, edit, and create files.
// Everything is plain and self-contained because Playwright serializes this function.
export function installBackend({ chats = 6, rounds = 5, wave = 1500, expose = false } = {}) {
  const ROOT = "/work/projects";
  const WS = `${ROOT}/billing`;
  const MODEL = "grok-4.7";
  localStorage.setItem("twanagent.workspace", WS);
  localStorage.setItem("twanagent.conversation", JSON.stringify({ [WS]: "chat-0" }));
  localStorage.setItem("twanagent.permission", "approve-all");
  localStorage.setItem("twanagent.paneCollapsed", "off");
  localStorage.setItem("twanagent.fileTreeOpen", JSON.stringify({ [WS]: ["src", "src/ledger", "src/api", "tests"] }));

  // Deterministic text.
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const words = "the ledger keeps posted invoices while the cursor advances so check whether an empty batch still returns the totals before changing how rows are grouped for each account".split(" ");
  const prose = (n) => Array.from({ length: n }, () => words[Math.floor(rand() * words.length)]).join(" ");

  // Files.
  const files = new Map();
  const source = (name, lines) =>
    Array.from({ length: lines }, (_, i) =>
      i % 8 === 0 ? `export function ${name}${i}(total: number): number {` : i % 8 === 7 ? "}" : `  total = total + compute${i}(${i});`,
    ).join("\n") + "\n";
  const dirs = ["src", "src/ledger", "src/api", "src/ui", "tests", "docs"];
  const put = (path, text) => files.set(path, { text, base: text, modified: 1_700_000_000_000, edits: 0 });
  for (const n of ["README.md", "package.json", "tsconfig.json", "AGENTS.md", "vite.config.ts"]) put(n, source("root", 40));
  for (const d of ["src/ledger", "src/api", "src/ui", "tests", "docs"]) for (let i = 0; i < 14; i++) put(`${d}/item${i}.ts`, source(`item${i}`, d === "src/ledger" && i === 0 ? 800 : 120));
  put("src/index.ts", source("index", 80));
  let clock = 1_700_000_000_000;
  let created = 0;
  const edit = (path, i, tag) => {
    const f = files.get(path);
    const lines = f.text.split("\n");
    const at = (i % 5) * 8 + 1;
    const before = lines[at];
    lines[at] = `  total = total * ${tag};`;
    f.text = lines.join("\n");
    f.modified = clock += 1000;
    f.edits++;
    return { before, after: lines[at] };
  };
  const create = (path, text) => {
    files.set(path, { text, base: null, modified: (clock += 1000), edits: 1 });
    created++;
  };
  for (let i = 2; i < 8; i++) edit(`src/ui/item${i}.ts`, i, 100);
  const listDir = (dir) => {
    const prefix = dir ? `${dir}/` : "";
    const out = dirs.filter((d) => d.startsWith(prefix) && !d.slice(prefix.length).includes("/")).sort()
      .map((d) => ({ name: d.slice(prefix.length), path: d, kind: "dir", size: null, modified: null }));
    for (const p of [...files.keys()].sort()) {
      if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) {
        const f = files.get(p);
        out.push({ name: p.slice(prefix.length), path: p, kind: "file", size: f.text.length, modified: f.modified });
      }
    }
    return out;
  };
  const status = (stats) => [...files].filter(([, f]) => f.edits).map(([path, f]) => ({
    path, original: null, status: f.base === null ? "untracked" : "modified", staged: false, unstaged: true,
    additions: stats ? (f.base === null ? 10 : f.edits) : 0, deletions: stats && f.base !== null ? f.edits : 0,
  }));
  const summary = () => {
    const n = status(false).length;
    return { repo: true, current: "main", detached: false, commit: "abc1234", upstream: "origin/main", ahead: 1, behind: 0, dirty: n, staged: 0, unstaged: n, untracked: created, conflicts: 0 };
  };
  const diff = (path) => {
    const one = (p) => {
      const f = files.get(p);
      if (!f || !f.edits || f.base === null) return "";
      const a = f.base.split("\n"), b = f.text.split("\n");
      let out = `diff --git a/${p} b/${p}\nindex 111..222 100644\n--- a/${p}\n+++ b/${p}\n`;
      a.forEach((l, i) => { if (l !== b[i]) out += `@@ -${i + 1},1 +${i + 1},1 @@\n-${l}\n+${b[i]}\n`; });
      return out;
    };
    return path ? one(path) : [...files.keys()].map(one).join("");
  };

  // Chats.
  const anyFile = (c, r) => `src/${c % 2 ? "api" : "ledger"}/item${(c * 3 + r) % 14}.ts`;
  const reply = (c, t) => `Finished step ${t}. ${prose(30)}\n\n## Changes\n\n- \`${anyFile(c, t)}\` ${prose(10)}\n- **${prose(3)}** ${prose(10)}\n- ${prose(12)}\n\n\`\`\`ts\nconst total = sum(rows, ${t});\nconsole.log(total);\n\`\`\`\n\n${prose(40)} See \`${anyFile(c, t + 1)}\`.`;
  const base = Date.now() - 3600_000;
  const stamp = (i) => new Date(base - i * 60_000).toISOString();
  const store = new Map();
  const owners = new Map();
  const addChat = (ws, id, i, turns) => {
    const messages = [];
    for (let t = 0; t < turns; t++) {
      messages.push({ role: "user", content: `Look at part ${t} and ${prose(10)}.`, finishedAt: stamp(i) });
      for (let r = 0; r < 4; r++) {
        const cid = `h${t}-${r}`, p = anyFile(i, t + r);
        messages.push({ role: "assistant", content: r % 2 ? "" : `Checking \`${p}\`. ${prose(12)}`, reasoning: prose(80), model: MODEL,
          tool_calls: [{ id: cid, name: r === 3 ? "edit_file" : "read_file", arguments: JSON.stringify(r === 3 ? { path: p, old_string: "a = 1;", new_string: "a = 2;" } : { path: p }) }] });
        messages.push({ role: "tool", tool_call_id: cid, content: r === 3 ? `Edited ${p}` : source("hist", 40) });
      }
      messages.push({ role: "assistant", content: reply(i, t), reasoning: prose(40), model: MODEL, durationMs: 12000, finishedAt: stamp(i) });
    }
    store.set(id, { id, title: `Ledger task ${i}: ${prose(3)}`, created_at: stamp(i + 100), updated_at: stamp(i), kind: "chat", journey_id: null, sort_order: i,
      effort: "high", model: MODEL, models_used: [MODEL], context_window: 256000, permission: "approve-all", archived: false, instructions: "", parent_id: null,
      provider_account: null, preview: prose(12), messages, context_usage: { prompt_tokens: 40000, completion_tokens: 500, total_tokens: 40500 }, compaction: null });
    owners.set(id, ws);
  };
  const total = Math.max(chats, 12);
  for (let i = 0; i < total; i++) addChat(WS, `chat-${i}`, i, 6);
  const projects = ["billing", "search", "mobile", "infra"].map((name) => ({ name, path: `${ROOT}/${name}` }));
  projects.slice(1).forEach((p, k) => { for (let i = 0; i < 8; i++) addChat(p.path, `${p.name}-${i}`, 20 + k * 8 + i, 0); });
  const list = (ws) => [...store.values()].filter((c) => owners.get(c.id) === ws).map(({ messages, context_usage, compaction, ...row }) => row);

  // Bridge.
  const callbacks = new Map();
  const listeners = new Map();
  let nextId = 1;
  const stats = { calls: {}, unknown: {}, events: 0 };
  const emitRaw = (event, json) => {
    // Tauri evaluates the payload once per window and hands the same object to each listener.
    const set = listeners.get(event);
    if (!set?.size) return;
    const payload = JSON.parse(json);
    stats.events++;
    for (const id of [...set]) callbacks.get(id)?.({ event, id, payload });
  };

  const live = new Map();
  const runtime = { installed: true, logged_in: true, version: "1.0", email: null, default_model: MODEL, default_effort: "high",
    models: [{ id: MODEL, name: "Grok 4.7", efforts: [{ id: "high", label: "High" }, { id: "low", label: "Low" }], context_window: 256000, context_windows: [256000], provider: "xai" }],
    has_key: true, ready: true, hint: "", providers: [{ id: "xai", ready: true, hint: "" }] };
  const none = () => [];
  const nil = () => null;
  const handlers = {
    "plugin:event|listen": ({ event, handler }) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      return handler;
    },
    "plugin:event|unlisten": ({ event, eventId }) => { listeners.get(event)?.delete(eventId); return null; },
    app_version: () => "1.0.0",
    app_dev_build: () => false,
    app_update_check: nil,
    app_get_setting: nil,
    app_set_setting: nil,
    projects_root: () => ROOT,
    projects_location: () => ({ root: ROOT, legacy_root: "", moves: [] }),
    list_projects: () => projects,
    opened_workspaces: () => projects.map((p) => p.path),
    open_folder: ({ path }) => path,
    sidebar_snapshot: () => projects.map((p) => ({ ...p, remote: false, conversations: list(p.path), journeys: [] })),
    list_conversations: ({ workspace }) => list(workspace),
    list_journeys: none,
    get_conversation: ({ id, tailMessages, headOnly }) => {
      const c = store.get(id);
      if (!c) throw "conversation not found";
      if (headOnly) return { ...c, messages: [] };
      return tailMessages ? { ...c, messages: c.messages.slice(-tailMessages) } : c;
    },
    conversation_todos: ({ ids }) => {
      const out = {};
      for (const id of ids) {
        const rows = store.get(id)?.messages || [];
        const calls = rows.slice(rows.findLastIndex((m) => m.role === "user") + 1).flatMap((m) => m.tool_calls || []).filter((c) => c.name === "todo_write");
        if (calls.length) out[id] = calls;
      }
      return out;
    },
    save_conversation: ({ workspace, conversation }) => {
      const prev = store.get(conversation.id);
      const next = { ...prev, ...conversation };
      store.set(conversation.id, next);
      owners.set(conversation.id, workspace);
      return next;
    },
    runtime: () => runtime,
    runtime_cached: () => runtime,
    custom_models: none,
    local_turns: () => [...live.keys()].map((id) => ({ conversation_id: id, workspace: WS })),
    local_turn_start: ({ request }) => {
      const c = store.get(request.conversation_id);
      c.messages = request.messages;
      live.set(c.id, request);
      return null;
    },
    local_turn_stop: nil,
    grok_plan: () => ({ found: false, state: "", awaiting_approval: false, content: "" }),
    list_dir: ({ path }) => listDir(path || ""),
    tree_signature: ({ known }) => {
      const signature = `sig${created}`;
      return known === signature ? { signature, dirs: [], unchanged: true } : { signature, dirs, files: [...files.keys()] };
    },
    read_file: ({ path }) => { const f = files.get(path); if (!f) throw `no such file ${path}`; return f.text; },
    resolve_file: ({ path }) => path,
    existing_files: ({ paths }) => paths.filter((p) => files.has(p.replace(`${WS}/`, ""))),
    git_status: ({ stats: s }) => status(s),
    git_ignored: () => ({ repo: true, paths: ["node_modules"] }),
    git_diff: ({ path }) => diff(path),
    git_file_at: ({ path }) => files.get(path)?.base ?? "",
    git_branches: () => ({ current: "main", branches: ["main", "feature"], repo: true }),
    git_summary: summary,
    git_project_summary: summary,
    git_identity: () => ({ name: "Dev", email: "dev@example.com", configured: true }),
    git_log: () => Array.from({ length: 30 }, (_, i) => ({ hash: `${i}`.padStart(40, "a"), short: `abc${i}`, author: "Dev", at: stamp(i * 10), subject: `Fix ledger rounding ${i}` })),
    git_worktrees: ({ workspace }) => [{ path: workspace, head: "abc1234", branch: "main", bare: false, detached: false, main: true }],
    git_pull_requests: none,
    git_pull_requests_cached: none,
    git_branch_pull_request: nil,
    git_actions: nil,
    git_actions_cached: nil,
    list_machines: none,
    list_remote_projects: none,
    list_agent_servers: none,
    list_project_groups: none,
    list_skill_files: none,
    skill_states: none,
    mcp_catalog: none,
    mcp_auth_names: none,
    workspace_remote: nil,
    workspace_capabilities: nil,
    workspace_server_id: nil,
    usage_list: none,
    usage_cloud: none,
    usage_sync: () => 0,
    usage_for_conversation: none,
    live_commands: none,
    pty_open: () => "pty-1",
    pty_resize: nil,
    list_listening_ports: none,
  };

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (event, id) => listeners.get(event)?.delete(id) };
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: (cb) => { const id = nextId++; callbacks.set(id, cb); return id; },
    unregisterCallback: (id) => callbacks.delete(id),
    convertFileSrc: (p) => p,
    invoke: async (cmd, args = {}) => {
      stats.calls[cmd] = (stats.calls[cmd] || 0) + 1;
      const h = handlers[cmd];
      if (!h) {
        stats.unknown[cmd] = (stats.unknown[cmd] || 0) + 1;
        if (cmd.startsWith("plugin:")) return null;
        throw `not mocked: ${cmd}`;
      }
      // Requests and replies cross the bridge as JSON.
      const sent = JSON.parse(JSON.stringify(args));
      const reply = JSON.stringify(h(sent) ?? null);
      await null;
      return JSON.parse(reply);
    },
  };

  // Count React commits and keep a handle on the tree.
  const counts = { components: {}, total: 0, commits: 0 };
  let fiberRoot = null;
  const nameOf = (f) => { const t = f.type; return ((t && (t.displayName || t.name || t.type?.name || t.render?.name)) || "anonymous").replace(/\$\d+$/, ""); };
  const visit = (fiber) => {
    for (let f = fiber; f; f = f.sibling) {
      if ((f.tag === 0 || f.tag === 11 || f.tag === 15) && (f.flags & 1)) {
        const n = nameOf(f);
        counts.components[n] = (counts.components[n] || 0) + 1;
        counts.total++;
      }
      if (f.child && (!f.alternate || f.alternate.child !== f.child)) visit(f.child);
    }
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {},
    onScheduleFiberRoot() {}, onPostCommitFiberRoot() {}, onCommitFiberUnmount() {},
    onCommitFiberRoot(_id, r) { fiberRoot = r; if (window.bench.counting) { counts.commits++; visit(r.current.child); } },
  };
  const find = (f, test) => {
    for (; f; f = f.sibling) {
      if (test(f)) return f;
      const hit = f.child && find(f.child, test);
      if (hit) return hit;
    }
    return null;
  };
  const model = () => (fiberRoot ? find(fiberRoot.current, (f) => f.memoizedProps?.value?.send && f.memoizedProps?.sidebar)?.memoizedProps.value : null);
  const pane = () => document.querySelector('[aria-label="Resize workspace pane"]')?.parentElement;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, what, ms = 10000) => {
    const end = Date.now() + ms;
    while (!test()) {
      if (Date.now() > end) {
        const m = model();
        const state = m ? JSON.stringify([m.activeId, m.messages?.length, m.tabItems, m.flash]) : `no model, root=${!!fiberRoot}`;
        throw new Error(`timed out waiting for ${what} ${state}`);
      }
      await sleep(50);
    }
  };

  // One fixed timeline for every turn, in the order the backend emits.
  function timeline() {
    seed = 99;
    const steps = [];
    const after = [];
    for (let c = 0; c < chats; c++) {
      const id = `chat-${c}`;
      const req = live.get(id);
      const msgs = req.messages.slice();
      let saved = msgs.length;
      let usage = store.get(id).context_usage;
      const at = (t, kind, extra = {}) => steps.push({ t, json: JSON.stringify({ stream_id: id, kind, text: null, tool_calls: null, usage: null, thinking: null, reasoning_items: null, content_blocks: null, conversation: null, epoch: 0, ...extra }) });
      const save = (t) => {
        at(t, "saved", { conversation: { id, messages: msgs.slice(saved), from_index: saved, context_usage: usage } });
        saved = msgs.length;
      };
      const stream = (t, kind, text, parts, span) => {
        const size = Math.ceil(text.length / parts);
        for (let i = 0; i * size < text.length; i++) at(t + (i * span) / parts, kind, { text: text.slice(i * size, (i + 1) * size) });
      };
      for (let r = 0; r < rounds; r++) {
        const t0 = r * wave + (c * (wave * 0.15)) / chats;
        const sp = (x) => t0 + x * wave;
        const reasoning = prose(90);
        const text = r % 2 ? "" : `Updating \`${anyFile(c, r)}\` next. ${prose(16)}`;
        at(sp(0), "status", { text: "Waiting for the model" });
        at(sp(0.02), "status", { text: "Thinking" });
        stream(sp(0.03), "reasoning", reasoning, 12, wave * 0.2);
        if (text) stream(sp(0.24), "delta", text, 8, wave * 0.15);
        usage = { prompt_tokens: usage.prompt_tokens + 1500, completion_tokens: 300, total_tokens: usage.prompt_tokens + 1800 };
        const calls = [];
        const call = (name, args, label, out) => {
          const tc = { id: `c${c}r${r}n${calls.length}`, name, arguments: JSON.stringify(args) };
          const t = sp(0.4 + calls.length * 0.04);
          at(t, "tool", { text: name, tool_calls: [tc] });
          at(t, "status", { text: label });
          calls.push([tc, out, t]);
          return t;
        };
        const read = anyFile(c, r + 5);
        call("read_file", { path: read }, `Reading ${read}`, files.get(read).text.slice(0, 3000));
        // The first chat keeps editing the file the editor shows.
        const target = c === 0 ? "src/ledger/item0.ts" : anyFile(c, r);
        const { before, after: now } = edit(target, r, `${c + 1}${r}77`);
        const f = files.get(target);
        const t = call("edit_file", { path: target, old_string: before, new_string: now }, `Editing ${target}`, `Edited ${target}`);
        // Hold the change back until its event.
        (pending.get(target) || pending.set(target, []).get(target)).push({ t, text: f.text, base: f.base, modified: f.modified, edits: f.edits });
        at(t + 5, "refresh");
        if (r % 2 === 1) {
          const fresh = `src/ledger/new_${c}_${r}.ts`;
          const body = source("fresh", 10);
          const tc = call("write_file", { path: fresh, contents: body }, `Writing ${fresh}`, `Wrote ${fresh}`);
          steps.push({ t: tc, run: () => create(fresh, body) });
          at(tc + 5, "refresh");
        }
        msgs.push({ role: "assistant", content: text, reasoning, tool_calls: calls.map((x) => x[0]), model: MODEL });
        for (const [tc, out] of calls) msgs.push({ role: "tool", tool_call_id: tc.id, content: out });
        save(sp(0.55));
      }
      const t0 = rounds * wave + c * 30;
      const final = `All done for marker${c}end. ${reply(c, 1)}\n\nmarker${c}tail`;
      at(t0, "status", { text: "Waiting for the model" });
      stream(t0 + 20, "delta", final, 20, 1000);
      at(t0 + 1050, "reply", { text: final });
      msgs.push({ role: "assistant", content: final, model: MODEL });
      save(t0 + 1060);
      at(t0 + 1060, "done");
      after.push([id, msgs, usage]);
      steps.push({ t: t0 + 1070, run: () => { const row = store.get(id); row.messages = msgs; row.context_usage = usage; live.delete(id); } });
      at(t0 + 1070, "idle");
    }
    return steps;
  }
  const pending = new Map();
  const originals = new Map([...files].map(([p, f]) => [p, { ...f }]));

  // Other benchmarks build on the same stand-in backend.
  if (expose) window.benchBackend = { ROOT, WS, MODEL, files, dirs, projects, store, owners, handlers, stats, counts, list, prose, source, rand, stamp, emitRaw };

  window.bench = {
    counting: false,
    stats,
    model,
    async ready() {
      await until(() => { const m = model(); return m && m.activeId === "chat-0" && m.messages?.length && pane()?.innerText.includes("item1.ts"); }, "the app");
    },
    async setup(scene) {
      if (scene === "split") {
        await model().openChat("chat-1");
        await until(() => model().activeId === "chat-1", "second chat");
        await model().openChat("chat-0");
        await until(() => model().activeId === "chat-0", "first chat");
        await sleep(200);
        model().splitChat("chat-0");
        await until(() => model().splitChatIds.length === 2, "split");
      }
      if (scene === "editor") {
        model().openWorkspaceFile("src/ledger/item0.ts", "pin", "edit");
        await until(() => document.querySelector(".cm-content"), "editor");
        const tab = [...pane().querySelectorAll("button, [role=tab]")].find((b) => /^git/i.test((b.getAttribute("aria-label") || b.title || b.textContent || "").trim()));
        if (!tab) throw new Error("no git tab");
        tab.click();
        await until(() => pane().innerText.includes("item7") && !pane().innerText.includes("item13.ts"), "git pane");
      }
    },
    async start() {
      const sends = [];
      for (let c = 0; c < chats; c++) sends.push(model().send(`chat-${c}`, `Rework ledger part ${c}.`));
      this.sends = sends;
      await until(() => live.size === chats, `all turns (${live.size})`);
      this.steps = timeline();
      for (const [p] of pending) files.set(p, { ...originals.get(p) });
      for (const [p, rows] of pending) for (const { t, ...f } of rows) this.steps.push({ t, run: () => files.set(p, f) });
      this.steps.sort((a, b) => a.t - b.t);
      stats.calls = {};
      stats.events = 0;
      this.counting = true;
    },
    async play() {
      // Each event is due at a fixed time. Late events are still delivered one task each.
      const t0 = performance.now();
      let latest = 0;
      for (const s of this.steps) {
        const wait = t0 + s.t - performance.now();
        if (wait > 4) await sleep(wait);
        else await new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = r; ch.port2.postMessage(0); });
        latest = Math.max(latest, performance.now() - t0 - s.t);
        if (s.run) s.run();
        else emitRaw("dev-local-turn", s.json);
      }
      await Promise.all(this.sends);
      // Let the debounced file refresh land.
      await sleep(1000);
      this.counting = false;
      return { ...counts, calls: stats.calls, events: stats.events, lag: Math.round(latest) };
    },
    idle() { return Object.keys(model().runningTurns).length === 0; },
    shown(text) { return document.body.innerText.includes(text); },
  };
}
