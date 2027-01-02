// Fixture data and the captain half of the stand-in Tauri backend for captain-render-scan.
// Builds on the backend of multi-chat-bench. Everything here is deterministic.

export const CAPTAIN = "cap-0";
export const OTHER_CAPTAIN = "cap-1";
export const LIVE_MEMBERS = ["m-live-0", "m-live-1", "m-live-2"];
/** A captain with weeks of history, opened for the first time by `open-cold`. */
export const LONG_CAPTAIN = "cap-long";
export const LONG_LIVE = ["l-live-0", "l-live-1"];

export function installCaptains() {
  const B = globalThis.window.benchBackend;
  const { WS, MODEL, store, owners, handlers, projects, prose, emitRaw } = B;
  const template = { ...store.get("chat-0") };
  store.clear();
  owners.clear();
  const base = Date.now();
  const ago = (min) => new Date(base - min * 60_000).toISOString();
  const emit = (event, payload) => emitRaw(event, JSON.stringify(payload));

  const add = (ws, id, extra) => {
    const row = { ...template, id, title: id, created_at: ago(600), updated_at: ago(30), sort_order: store.size, preview: prose(10), messages: [], ...extra };
    store.set(id, row);
    owners.set(id, ws);
    return row;
  };

  let n = 0;
  const round = (calls, at, content = "") => {
    const made = calls.map(([name, args, out]) => [{ id: `t${++n}`, name, arguments: JSON.stringify(args) }, out]);
    return [
      { role: "assistant", content, model: MODEL, tool_calls: made.map((c) => c[0]), finishedAt: at },
      ...made.filter((c) => c[1] !== undefined).map(([c, out]) => ({ role: "tool", tool_call_id: c.id, content: out })),
    ];
  };
  const say = (content, at) => ({ role: "assistant", content, model: MODEL, author_kind: "captain", finishedAt: at });
  const user = (content, at, extra = {}) => ({ role: "user", content, finishedAt: at, ...extra });
  const post = (id, name, content, at) => ({ role: "assistant", content, author_kind: "teammate", author_id: id, author_name: name, finishedAt: at });
  const reply = (t) => `Step ${t} is wrapped up. ${prose(24)}\n\n- \`src/ledger/item${t % 10}.ts\` ${prose(10)}\n- **${prose(3)}** ${prose(10)}\n- ${prose(12)}\n\n${prose(30)}`;
  const report = (t) => `I fixed part ${t} of the ledger and checked it.\n\n${prose(40)}\n\n- ${prose(10)}\n- ${prose(10)}`;
  const plan = (title, steps) => ["set_plan", { title, steps }, "Plan shown: ok"];
  const assign = (id, name, role, task) => ["assign", { role, task, name }, `${name} started.\nMember id: ${id}`];

  const work = (i, k) => {
    const p = `src/ledger/item${(i + k) % 14}.ts`;
    const kind = (i + k) % 4;
    if (kind === 0) return ["read_file", { path: p }, "export const a = 1;\n".repeat(20)];
    if (kind === 1) return ["edit_file", { path: p, old_string: "a = 1;", new_string: "a = 2;\nb = 3;" }, `Edited ${p}`];
    if (kind === 2) return ["grep", { pattern: `total${k}`, path: "src" }, `${p}:3: total`];
    return ["run_command", { command: "npm test", description: "Run ledger tests" }, "# pass 12\n# fail 0"];
  };
  const member = (captain, id, name, role, task, start, end, i, final) => {
    const at = ago(start);
    const messages = [
      user(task, at),
      ...round([plan(`Work ${i}`, [{ text: "Look around", status: "done" }, { text: "Make the change", status: final ? "done" : "active" }, { text: "Check it", status: final ? "done" : "todo" }])], at),
    ];
    for (let k = 0; k < 6; k++) messages.push(...round([work(i, k)], at, k % 3 === 0 ? `Checking ${prose(8)}.` : ""));
    if (final) messages.push({ role: "assistant", content: final, model: MODEL, finishedAt: ago(end) });
    add(owners.get(captain), id, { kind: "teammate", parent_id: captain, title: name, instructions: `role:${role}`, created_at: at, updated_at: ago(end), preview: final || task, messages });
  };

  const captains = [];
  const members = [];
  const colors = ["blue", "violet", "rose", "amber", "green", "cyan", "tide", "dusk"];
  const names = ["Ada", "Linus", "Grace", "Iris", "Hopper", "Turing", "Knuth", "Liskov"];
  const captain = (ws, id, name, i, extra = {}) => {
    const row = { id, name, home: ws, avatar: "wave", color: colors[i % colors.length], seed: i + 1, settings: { job: `Own the ledger work. ${prose(12)}` }, remote: false, created_at: base - 86400_000 + i * 1000, busy: false, needs_you: false, activity: 5, seen: 5, ...extra };
    captains.push(row);
    return row;
  };

  // Ordinary chats fill the sidebar.
  projects.forEach((p, k) => {
    for (let i = 0; i < 14; i++) {
      const at = 20 + (i * 4 + k) * 7;
      const id = k === 0 ? `chat-${i}` : `${p.name}-${i}`;
      const topic = ["Ledger", "Webhooks", "Search", "Deploy"][i % 4];
      add(p.path, id, {
        title: `${topic} task ${k}-${i}: ${prose(3)}`,
        updated_at: ago(at),
        messages: [user(`Look at ${id}.`, ago(at)), { role: "assistant", content: `marker-${id}. ${prose(20)}`, model: MODEL, finishedAt: ago(at) }],
      });
    }
  });

  names.forEach((name, i) => {
    const id = `cap-${i}`;
    const ws = i < 3 ? WS : projects[i % projects.length].path;
    captain(ws, id, name, i, i === 4 ? { activity: 7 } : {});
    const messages = [];
    for (let t = 0; t < 4; t++) {
      const at = ago(300 - t * 40);
      messages.push(user(`Question ${t} for ${name}: ${prose(10)}`, at), ...round([["read_file", { path: "src/index.ts" }, "x"]], at), say(reply(t), at));
    }
    add(ws, id, { kind: "captain", title: name, updated_at: ago(8 + i * 6), messages });
  });

  const roles = ["scout", "builder", "tester", "reviewer"];
  const sums = {};
  // Varied history: requests, teams, plans, and every kind of card.
  const past = (owner, prefix, total, from, gap) => {
  const history = [];
  for (let t = 0; t < total; t++) {
    const start = from - t * gap;
    const at = ago(start);
    if (t === 2) history.push(user("[Routine]\n\nCheck the nightly build.", at, { author_kind: "routine", author_name: "Nightly check" }));
    else if (t === 5) history.push(user(`[Handoff]\n\nPlease look at ${prose(12)}`, at, { author_kind: "handoff", author_id: "cap-1", author_name: "Linus" }));
    else history.push(user(`Please handle part ${t}: ${prose(14)}`, at));
    history.push(...round([["read_file", { path: `src/api/item${t}.ts` }, "x"], ["grep", { pattern: "total" }, "src/index.ts:1: total"]], at));
    const id = `${prefix}-${t}`;
    const name = `Worker ${t}`;
    const task = `Handle part ${t} of the ledger. ${prose(10)}`;
    const final = report(t);
    const calls = [assign(id, name, roles[t % 4], task)];
    const team = [[id, name, roles[t % 4], task, final]];
    if (t % 3 === 0) {
      const id2 = `${prefix}-${t}b`;
      const task2 = `Verify part ${t}. ${prose(8)}`;
      calls.push(assign(id2, `Checker ${t}`, "tester", task2));
      team.push([id2, `Checker ${t}`, "tester", task2, report(t + 50)]);
    }
    if (t % 4 === 1) history.push(...round([plan(`Plan ${t}`, [{ text: "Scout", status: "done" }, { text: "Build", status: "done", member: name }])], at));
    history.push(...round(calls, at));
    team.forEach(([mid, mname, role, mtask, mfinal], k) => {
      member(owner, mid, mname, role, mtask, start, start - 10, t + k, mfinal);
      sums[mid] = { role, runs: [{ task: mtask, report: mfinal, outcome: "done", steps: 6, files: 2, read: 2, additions: 4, deletions: 2, findings: role === "reviewer" ? 2 : 0, checks: [{ kind: "tests", ok: true, label: "12 tests passed" }] }] };
      history.push(post(mid, mname, "Working.", at));
    });
    history.push(say(`I started ${name}. ${prose(12)}`, at));
    for (const [mid, mname, , , mfinal] of team) history.push(post(mid, mname, mfinal, ago(start - 10)));
    const later = ago(start - 11);
    history.push(user("[Wake]\n\nYour team reported.", later, { author_kind: "wake" }));
    if (t % 4 === 0) history.push(...round([["show_card", { kind: "stats", title: `Numbers ${t}`, stats: [{ label: "Time", value: "1.2s", change: "-30%", tone: "good" }, { label: "Rows", value: "420" }, { label: "Errors", value: "0" }] }, "Card shown."]], later));
    if (t % 4 === 1) history.push(...round([["show_card", { kind: "files", title: `Files ${t}`, files: [{ path: "src/index.ts", note: prose(6) }, { path: "src/ledger/item1.ts", note: prose(6) }] }, "Card shown."]], later));
    if (t % 4 === 2) history.push(...round([["show_card", { kind: "findings", title: `Findings ${t}`, findings: [{ title: "Rounding drift", detail: prose(10), severity: "high", path: "src/index.ts:4" }, { title: "Missing test", severity: "low" }] }, "Card shown."]], later));
    if (t % 4 === 3) history.push(...round([["show_card", { kind: "chart", title: `Trend ${t}`, unit: "ms", points: [1, 2, 3, 4, 5].map((v) => ({ label: `d${v}`, value: v * 10 })) }, "Card shown."]], later));
    if (t === 3) history.push(...round([["remember", { note: "The ledger uses cents." }, "Saved memory mem1."]], later));
    history.push(say(reply(t), later));
  }
  return history;
  };
  const history = past(CAPTAIN, "m", 8, 500, 50);

  // Child captains.
  const kids = [["kid-0", "Migration", "done"], ["kid-1", "Docs pass", "active"], ["kid-2", "Old audit", "closed"]];
  kids.forEach(([id, name, phase], i) => {
    captain(WS, id, name, 10 + i, { child: { parent_captain_id: CAPTAIN, phase, summary: phase === "done" ? prose(12) : "" } });
    add(WS, id, { kind: "captain", title: name, updated_at: ago(15), messages: [user(`[Child captain started by Ada, not a new message.]\n\nDo ${name}.`, ago(90), { author_kind: "child_start", author_id: CAPTAIN, author_name: "Ada" }), say(reply(i), ago(80))] });
    history.push(user(`Start ${name}.`, ago(95 - i)), ...round([["create_child_captain", { name, task: `Do ${name}.` }, `Started child captain ${name}.\nChild id: ${id}`]], ago(95 - i)), say(`${name} is on it.`, ago(95 - i)));
  });
  captain(WS, "kid-3", "Flaky tests", 14, { child: { parent_captain_id: OTHER_CAPTAIN, phase: "paused", summary: "" } });
  add(WS, "kid-3", { kind: "captain", title: "Flaky tests", messages: [say(reply(1), ago(60))] });

  // Work under way.
  const now = ago(4);
  const crew = [["m-live-0", "Builder One", "builder"], ["m-live-1", "Scout Two", "scout"], ["m-live-2", "Tester Three", "tester"]];
  history.push(user(`Ship the invoice export. ${prose(12)}`, now));
  history.push(...round([plan("Invoice export", [
    { text: "Map the ledger", status: "done" },
    { text: "Build the export", status: "active", member: "Builder One" },
    { text: "Find edge cases", status: "active", member: "Scout Two" },
    { text: "Test the export", status: "active", member: "Tester Three" },
    { text: "Review", status: "todo" },
  ])], now));
  history.push(...round(crew.map(([id, name, role]) => assign(id, name, role, `${name} handles the export.`)), now));
  crew.forEach(([id, name, role], i) => {
    member(CAPTAIN, id, name, role, `${name} handles the export.`, 4, 1, i, "");
    history.push(post(id, name, "Working.", now));
    members.push({ id, captain_id: CAPTAIN, name, role, status: "Starting", started_at: base - 240_000 });
  });
  history.push(say(`The team is on the export. ${prose(16)}`, now));
  store.get(CAPTAIN).messages = history;

  // Another captain has a member of its own.
  const otherTask = "Watch the queue.";
  const other = store.get("cap-2");
  other.messages.push(user("Watch the queue please.", ago(6)), ...round([assign("m-other", "Watcher", "scout", otherTask)], ago(6)), post("m-other", "Watcher", "Working.", ago(6)), say("Watching.", ago(6)));
  member("cap-2", "m-other", "Watcher", "scout", otherTask, 6, 2, 2, "");
  members.push({ id: "m-other", captain_id: "cap-2", name: "Watcher", role: "scout", status: "Starting", started_at: base - 360_000 });

  // Days of history, with work still under way.
  captain(WS, LONG_CAPTAIN, "Ritchie", 20);
  const long = add(WS, LONG_CAPTAIN, { kind: "captain", title: "Ritchie", updated_at: ago(200) });
  long.messages = past(LONG_CAPTAIN, "l", 40, 40 * 200 + 100, 200);
  const longCrew = [[LONG_LIVE[0], "Builder Long", "builder"], [LONG_LIVE[1], "Tester Long", "tester"]];
  long.messages.push(user(`Rework the archive. ${prose(12)}`, now));
  long.messages.push(...round([plan("Archive rework", [
    { text: "Map the archive", status: "done" },
    { text: "Rebuild it", status: "active", member: "Builder Long" },
    { text: "Test it", status: "active", member: "Tester Long" },
    { text: "Ship", status: "todo" },
  ])], now));
  long.messages.push(...round(longCrew.map(([id, name, role]) => assign(id, name, role, `${name} handles the archive.`)), now));
  longCrew.forEach(([id, name, role], i) => {
    member(LONG_CAPTAIN, id, name, role, `${name} handles the archive.`, 4, 1, i, "");
    long.messages.push(post(id, name, "Working.", now));
    members.push({ id, captain_id: LONG_CAPTAIN, name, role, status: "Starting", started_at: base - 240_000 });
  });
  long.messages.push(say(`The team is on the archive. ${prose(16)}`, now));

  localStorage.setItem("twanagent.conversation", JSON.stringify({ [WS]: CAPTAIN }));

  // One ordinary chat keeps running in the background.
  const live = new Set(["chat-5"]);
  handlers.local_turns = () => [...live].map((id) => ({ conversation_id: id, workspace: owners.get(id) }));
  handlers.local_turn_start = ({ request }) => {
    store.get(request.conversation_id).messages = request.messages;
    live.add(request.conversation_id);
    return null;
  };
  const find = (id) => captains.find((c) => c.id === id);
  handlers.captain_control = ({ request }) => {
    switch (request.op) {
      case "list":
        return { captains, approvals: [], members, activity: [], cursors: {}, features: ["member_message", "follow_up", "retry", "child_captains", "team_summary"] };
      case "team_summary":
        return { members: Object.fromEntries(request.member_ids.filter((id) => sums[id]).map((id) => [id, sums[id]])) };
      case "get":
        return { captain: find(request.id), memories: [{ id: "mem1", text: "The ledger uses cents.", updated_at: base }], routines: [] };
      case "seen": {
        const row = find(request.id);
        if (row) row.seen = row.activity;
        return { ok: true };
      }
      case "available":
        return { skills: [], connectors: [] };
      default:
        return { ok: true };
    }
  };

  const turn = (id, kind, extra = {}) => emit("dev-local-turn", { stream_id: id, kind, text: null, tool_calls: null, usage: null, thinking: null, reasoning_items: null, content_blocks: null, conversation: null, epoch: 0, ...extra });

  return {
    store, owners, find, members, round, say, user, post, work, reply, report, turn,
    changed: (id) => emit("dev-captains", id),
    follow(id) {
      live.add(id);
      emit("dev-chat-prompted", { id, workspace: owners.get(id), captain: true });
    },
    end(id) {
      live.delete(id);
      turn(id, "idle");
    },
    push(id, ...rows) {
      const c = store.get(id);
      c.messages = [...c.messages, ...rows];
      return c.messages;
    },
    channel(id, ...rows) {
      turn(id, "channel", { conversation: { id, messages: this.push(id, ...rows) } });
    },
  };
}
