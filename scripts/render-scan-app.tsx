import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { publishComposerDraft } from "../src/lib/composer-draft";
import { AppProvider } from "../src/state/app-state";
import { MainProvider, type MainModel, type SidebarSlice } from "../src/views/main/context";
import { ChatColumn } from "../src/views/main/ChatColumn";

const noop = () => undefined;
const messages = Array.from({ length: 8 }, (_, i) => [
  { role: "user" as const, content: `Look at src/lib/prefs.ts and explain part ${i}.` },
  {
    role: "assistant" as const,
    content: `Part ${i} keeps the saved preference.\n\n- read the file\n- leave the default\n\nSee \`src/lib/prefs.ts\`.`,
    model: "grok",
  },
]).flat();

const sidebar = {
  activeId: "c1",
  allProjectGroups: [],
  conversations: [],
  sidebarReady: true,
  workspace: "/tmp/demo",
} as unknown as SidebarSlice;

const models = [{ id: "grok-3", name: "Grok" }];
const conversations = [{ id: "c1", title: "Chat", parent_id: null, kind: "chat" }];
const mentionFiles: never[] = [];
const queued: never[] = [];
const runningTurns = {};
const subagents: never[] = [];
const shellWaits: never[] = [];
const mcpServers: never[] = [];
const skills: never[] = [];
const scroller = { current: null };
const composerDockRef = { current: null };
const holdScrollForOlder = () => null;

function model(draft: string): MainModel {
  return {
    activeId: "c1",
    conversations,
    draft,
    drafts: { c1: draft },
    draftImages: {},
    draftPastes: [],
    messages,
    model: "grok-3",
    models,
    mentionFiles,
    queued,
    runningTurns,
    subagents,
    shellWaits,
    pendingByChat: {},
    usageByChat: {},
    planMode: "off",
    contextWindow: null,
    effort: "medium",
    permission: "confirm",
    runtime: null,
    scroller,
    composerDockRef,
    composerPad: 120,
    workspace: "/tmp/demo",
    openingId: "",
    turnStartedAt: 0,
    mcpServers,
    skills,
    mcpBusy: null,
    skillBusy: null,
    fileDrag: null,
    editingPending: null,
    pendingPlan: null,
    pendingShell: null,
    remoteWorkspace: null,
    send: noop,
    openChat: noop,
    holdScrollForOlder,
    setDraft: noop,
    setChatDraft: noop,
    allProjectGroups: [],
  } as unknown as MainModel;
}

function App() {
  useEffect(() => {
    const id = window.setTimeout(() => {
      for (let i = 1; i <= 20; i++) flushSync(() => publishComposerDraft("c1", `hello ${i}`));
      (window as unknown as { __scanDone?: () => void }).__scanDone?.();
    }, 0);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <AppProvider>
      <MainProvider value={model("hello")} sidebar={sidebar}>
        <ChatColumn />
      </MainProvider>
    </AppProvider>
  );
}

export function start() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  createRoot(root).render(<App />);
}
