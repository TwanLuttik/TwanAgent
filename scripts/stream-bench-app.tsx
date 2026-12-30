import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { getLiveStream, setLiveStream } from "../src/lib/live-stream";
import { AppProvider } from "../src/state/app-state";
import { MainProvider, type MainModel, type SidebarSlice } from "../src/views/main/context";
import { ChatColumn } from "../src/views/main/ChatColumn";

const words = "the parser keeps the saved preference while the stream continues so I should check whether the earlier branch handles an empty value before changing how rows are grouped".split(" ");
const prose = (n: number, seed = 0) => Array.from({ length: n }, (_, i) => words[(i * 7 + seed) % words.length]).join(" ");
const reply = (i: number) => `Step ${i} **checks** the value.\n\n- ${prose(14, i)}\n- ${prose(12, i + 3)}\n\n${prose(40, i + 5)} See \`value_${i}\`.`;

type Msg = { role: string; content: string; [key: string]: unknown };
const step = (i: number, tag: string): Msg[] => [
  {
    role: "assistant",
    content: i % 2 ? "" : reply(i),
    reasoning: prose(150, i),
    model: "grok-3",
    tool_calls: [{ id: `${tag}${i}`, name: "read_file", arguments: JSON.stringify({ path: `src/${tag}/file${i}.ts` }) }],
  },
  { role: "tool", tool_call_id: `${tag}${i}`, content: "ok" },
];

const history: Msg[] = [];
for (let t = 0; t < 4; t++) {
  history.push({ role: "user", content: `Explain part ${t} of the parser.` });
  history.push(...step(1, `h${t}`));
  history.push({ role: "assistant", content: reply(t), model: "grok-3", durationMs: 4000, finishedAt: "2026-01-01T10:00:00Z" });
}
history.push({ role: "user", content: "Rewrite the parser and keep the old format." });
for (let i = 0; i < 10; i++) history.push(...step(i, "open"));

const noop = () => undefined;
const none: never[] = [];
const conversations = [{ id: "c1", title: "Chat", parent_id: null, kind: "chat" }];
const sidebar = { activeId: "c1", allProjectGroups: none, conversations: none, sidebarReady: true, workspace: "/demo" } as unknown as SidebarSlice;
const base = {
  activeId: "c1",
  conversations,
  draft: "",
  drafts: {},
  draftImages: {},
  draftPastes: none,
  model: "grok-3",
  models: [{ id: "grok-3", name: "Grok" }],
  mentionFiles: none,
  queued: none,
  runningTurns: { c1: { activity: { kind: "thinking" }, startedAt: Date.now() - 60000, model: "grok-3" } },
  subagents: none,
  shellWaits: none,
  pendingByChat: {},
  usageByChat: {},
  planMode: "off",
  contextWindow: null,
  effort: "medium",
  permission: "confirm",
  runtime: null,
  scroller: { current: null },
  composerDockRef: { current: null },
  composerPad: 120,
  workspace: "/demo",
  openingId: "",
  turnStartedAt: 0,
  mcpServers: none,
  skills: none,
  mcpBusy: null,
  skillBusy: null,
  fileDrag: null,
  editingPending: null,
  pendingPlan: null,
  pendingShell: null,
  remoteWorkspace: null,
  send: noop,
  openChat: noop,
  stickToBottom: { current: true },
  setDraft: noop,
  setChatDraft: noop,
  allProjectGroups: none,
};

let show: (messages: Msg[]) => void = noop;
function App() {
  const [messages, setMessages] = useState(history);
  show = setMessages;
  return (
    <AppProvider>
      <MainProvider value={{ ...base, messages } as unknown as MainModel} sidebar={sidebar}>
        <div style={{ position: "relative", display: "flex", height: "100vh" }}>
          <ChatColumn />
        </div>
      </MainProvider>
    </AppProvider>
  );
}
createRoot(document.getElementById("root")!).render(<App />);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** One update every 16 ms, paced on a fixed clock so a slow frame does not stretch the run. */
async function stream(count: number, each: (i: number) => void) {
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    each(i);
    await wait(Math.max(0, start + (i + 1) * 16 - performance.now()));
  }
  await wait(400);
}
const thought = prose(3000, 1);
Object.assign(window, {
  bench: {
  openHeight: () => document.querySelector("button[aria-expanded=true]")?.nextElementSibling?.getBoundingClientRect().height ?? 0,
  shown(go: string) {
    const page = (base.scroller.current as unknown as HTMLElement).textContent ?? "";
    if (go === "save") return page.includes("file109.ts");
    if (go === "answer") {
      const end = getLiveStream().streamText.slice(-30).trim().split(/[\n*`]/).pop()!;
      return page.replace(/\s+/g, " ").includes(end.trim());
    }
    const body = document.querySelector(".thinking-scroll")!;
    const box = body.parentElement!.getBoundingClientRect();
    const rect = body.getBoundingClientRect();
    return getLiveStream().streamReasoning.trim().endsWith(body.textContent!) && box.height === 40 && box.width > 200 && Math.abs(rect.bottom - box.bottom) < 2;
  },
  follow() {
    const s: HTMLElement = base.scroller.current!;
    s.scrollTop = s.scrollHeight;
    new ResizeObserver(() => (s.scrollTop = s.scrollHeight)).observe(s.firstElementChild!);
  },
  prime() {
    setLiveStream({ streamText: "", streamReasoning: thought.slice(0, 2000), liveTools: [] });
  },
  think: () => stream(200, (i) => setLiveStream({ streamReasoning: thought.slice(0, 2000 + (i + 1) * 24) })),
  primeAnswer() {
    setLiveStream({ streamReasoning: "", streamText: Array.from({ length: 6 }, (_, i) => reply(i)).join("\n\n") + "\n\n" });
  },
  answer() {
    const text = Array.from({ length: 6 }, (_, i) => reply(i)).join("\n\n") + "\n\n";
    const more = Array.from({ length: 20 }, (_, i) => reply(i + 6)).join("\n\n");
    return stream(150, (i) => setLiveStream({ streamText: text + more.slice(0, (i + 1) * 8) }));
  },
  primeSave() {
    setLiveStream({ streamText: "", streamReasoning: "" });
  },
  async save() {
    // Each tool result arrives from IPC as a fresh copy of the whole history.
    let messages = history.slice();
    for (let i = 0; i < 10; i++) {
      messages = structuredClone([...messages, ...step(i + 100, "save")]);
      const next = messages;
      flushSync(() => show(next));
      await wait(100);
    }
    await wait(300);
  },
  },
});
