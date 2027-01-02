// Mounts the real main screen on the stand-in backend and drives each scenario.
import { createRoot } from "react-dom/client";
import { focusCaptainMember } from "../src/lib/captain";
import { captainOverview, refreshCaptains } from "../src/lib/captain-store";
import { peekComposerDraft } from "../src/lib/composer-draft";
import { AppProvider } from "../src/state/app-state";
import { MainView } from "../src/views/MainView";
import { CAPTAIN, LIVE_MEMBERS, LONG_CAPTAIN, LONG_LIVE, OTHER_CAPTAIN } from "./captain-render-scan-backend.mjs";

const g = globalThis as any;
const B = g.__captainBench;
const advance: (ms: number) => Promise<void> = g.__advance;
const model = () => g.bench.model();

async function until(test: () => unknown, what: string, ms = 15000) {
  for (let waited = 0; !test(); waited += 50) {
    if (waited > ms) throw new Error(`timed out waiting for ${what}; active=${model()?.activeId}\n${document.body.textContent?.slice(0, 1500)}`);
    await advance(50);
  }
}

function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field.tagName === "TEXTAREA" ? g.HTMLTextAreaElement.prototype : g.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
  field.dispatchEvent(new g.Event("input", { bubbles: true }));
}

const stamp = () => new Date().toISOString();
const feedText = () => document.querySelector(".channel-feed")?.textContent ?? "";
const liveRow = (id: string) => B.members.find((m: any) => m.id === id);
const statuses = (i: number) => [`Reading src/api/item${i}.ts`, `Editing src/ledger/item${i}.ts`, `Searching for total${i}`, `Running Check batch ${i}`][i % 4];

async function open(id: string) {
  void model().openSidebarChat(B.owners.get(id), id);
  await until(() => model().activeId === id && !model().openingId && model().messages?.length, id);
  await advance(600);
}

/** Opens the long captain and waits until its feed, its team, and the settle timers are done. */
async function openLong() {
  void model().openSidebarChat(B.owners.get(LONG_CAPTAIN), LONG_CAPTAIN);
  await until(() => model().activeId === LONG_CAPTAIN && feedText().includes("The team is on the archive"), "the long captain feed");
  await until(() => document.querySelector(".story-event[data-active]"), "the long captain's team");
  await advance(3000);
}

export async function mount(root: HTMLElement) {
  createRoot(root).render(
    <AppProvider>
      <MainView />
    </AppProvider>,
  );
  await until(() => model()?.activeId === CAPTAIN && feedText().includes("The team is on the export"), "the captain feed");
  await until(() => captainOverview().loaded && document.querySelector(".story-event[data-active]"), "the team pane");
  // Let startup reads, the unread settle timer, and the first polls pass.
  await advance(6000);
}

type Scenario = { setup?: () => Promise<void>; run: () => Promise<void>; after?: () => Promise<void> };

const composer = () => document.querySelector<HTMLTextAreaElement>("form textarea")!;
const search = () => document.querySelector<HTMLInputElement>('input[aria-label="Search chats"]')!;

export const scenarios: Record<string, Scenario> = {
  "composer-typing": {
    async run() {
      const text = "please check the export";
      for (let i = 1; i <= 20; i++) {
        type(composer(), text.slice(0, i));
        await advance(80);
      }
      if (peekComposerDraft(CAPTAIN) !== text.slice(0, 20)) throw new Error("typing did not reach the draft");
    },
    async after() {
      type(composer(), "");
      await advance(1500);
    },
  },

  "captain-stream": {
    async setup() {
      B.find(CAPTAIN).busy = true;
      B.push(CAPTAIN, B.user("[Wake]\n\nCheck on the export.", stamp(), { author_kind: "wake" }));
      B.follow(CAPTAIN);
      B.changed(CAPTAIN);
      await advance(800);
    },
    async run() {
      for (let r = 0; r < 4; r++) {
        const [call, out] = B.round([["read_file", { path: `src/api/item${r}.ts` }, "export const a = 1;"]], stamp());
        B.turn(CAPTAIN, "tool", { text: "read_file", tool_calls: call.tool_calls });
        await advance(150);
        B.channel(CAPTAIN, call, out);
        await advance(250);
      }
      const text = B.reply(99) + "\n\nstream-finished";
      for (let i = 0; i < 20; i++) {
        const size = Math.ceil(text.length / 20);
        B.turn(CAPTAIN, "delta", { text: text.slice(i * size, (i + 1) * size) });
        await advance(50);
      }
      B.push(CAPTAIN, B.say(text, stamp()));
      B.turn(CAPTAIN, "reply", { text });
      await advance(300);
      B.find(CAPTAIN).busy = false;
      B.end(CAPTAIN);
      B.changed(CAPTAIN);
      await advance(1500);
      if (!feedText().includes("stream-finished")) throw new Error("reply missing");
    },
  },

  "member-progress": {
    async run() {
      for (let i = 0; i < 10; i++) {
        const id = LIVE_MEMBERS[i % LIVE_MEMBERS.length];
        liveRow(id).status = statuses(i);
        if (i % 3 === 0) B.push(id, ...B.round([B.work(i, 1)], stamp()));
        await refreshCaptains();
        await advance(600);
      }
    },
  },

  "store-updates": {
    async run() {
      for (let i = 0; i < 10; i++) {
        if (i % 2 === 0) {
          if (i === 4) {
            // The open captain reports a change that leaves its list as it was.
            B.changed(CAPTAIN);
          } else {
            liveRow("m-other").status = statuses(i >> 1);
            B.changed("cap-2");
          }
        } else {
          const row = B.find(`cap-${3 + (i >> 1)}`);
          row.activity += 1;
          B.store.get(row.id).preview = `News ${i} from ${row.name}`;
          B.store.get(row.id).updated_at = stamp();
          B.push(row.id, B.say(`News ${i} from ${row.name}`, stamp()));
          B.changed(row.id);
        }
        await advance(400);
      }
      await advance(1200);
    },
  },

  "sidebar-search": {
    async run() {
      const word = "webhook";
      for (let i = 1; i <= word.length; i++) {
        type(search(), word.slice(0, i));
        await advance(120);
      }
      for (let i = word.length - 1; i >= 0; i--) {
        type(search(), word.slice(0, i));
        await advance(120);
      }
      await advance(300);
    },
  },

  "switch-chat": {
    async setup() {
      await open(OTHER_CAPTAIN);
      await open("chat-1");
      await open(CAPTAIN);
      await advance(3000);
    },
    async run() {
      for (const id of [OTHER_CAPTAIN, "chat-1", "chat-2", CAPTAIN]) await open(id);
    },
    async after() {
      await advance(3000);
    },
  },

  "idle-timers": {
    async run() {
      await advance(65_000);
    },
  },

  "rail-updates": {
    async setup() {
      model().setSidebarCollapsed(true);
      await advance(1000);
    },
    async run() {
      for (let i = 0; i < 6; i++) {
        if (i % 2) B.find("cap-5").activity += 1;
        else liveRow(LIVE_MEMBERS[2]).status = statuses(i >> 1);
        await refreshCaptains();
        await advance(500);
      }
    },
    async after() {
      model().setSidebarCollapsed(false);
      await advance(500);
    },
  },

  "open-cold": {
    async setup() {
      await open("chat-1");
      await advance(3000);
    },
    run: openLong,
  },

  "open-back": {
    async setup() {
      if (model().activeId !== LONG_CAPTAIN) await openLong();
      await open("chat-1");
      await advance(3000);
    },
    run: openLong,
  },

  "long-live": {
    async setup() {
      if (model().activeId !== LONG_CAPTAIN) await openLong();
    },
    async run() {
      for (let i = 0; i < 6; i++) {
        const id = LONG_LIVE[i % 2];
        liveRow(id).status = statuses(i);
        if (i % 3 === 0) B.push(id, ...B.round([B.work(i, 1)], stamp()));
        await refreshCaptains();
        await advance(600);
      }
      // One member finishes and the captain answers.
      const id = LONG_LIVE[0];
      B.members.splice(B.members.indexOf(liveRow(id)), 1);
      B.push(id, { role: "assistant", content: B.report(7), finishedAt: stamp() });
      B.find(LONG_CAPTAIN).busy = true;
      B.push(LONG_CAPTAIN, B.post(id, "Builder Long", B.report(7), stamp()), B.user("[Wake]\n\nYour team reported.", stamp(), { author_kind: "wake" }));
      B.follow(LONG_CAPTAIN);
      B.changed(LONG_CAPTAIN);
      await advance(800);
      for (let r = 0; r < 3; r++) {
        const [call, out] = B.round([["read_file", { path: `src/api/item${r}.ts` }, "export const a = 1;"]], stamp());
        B.turn(LONG_CAPTAIN, "tool", { text: "read_file", tool_calls: call.tool_calls });
        await advance(150);
        B.channel(LONG_CAPTAIN, call, out);
        await advance(250);
      }
      const text = B.reply(98) + "\n\nlong-finished";
      for (let i = 0; i < 10; i++) {
        const size = Math.ceil(text.length / 10);
        B.turn(LONG_CAPTAIN, "delta", { text: text.slice(i * size, (i + 1) * size) });
        await advance(50);
      }
      B.push(LONG_CAPTAIN, B.say(text, stamp()));
      B.turn(LONG_CAPTAIN, "reply", { text });
      await advance(300);
      B.find(LONG_CAPTAIN).busy = false;
      B.end(LONG_CAPTAIN);
      B.changed(LONG_CAPTAIN);
      await advance(1500);
      if (!feedText().includes("long-finished")) throw new Error("reply missing");
    },
    async after() {
      await open(CAPTAIN);
      await advance(3000);
    },
  },

  // Last, because the app remembers the picked member.
  "member-page": {
    async setup() {
      focusCaptainMember(CAPTAIN, LIVE_MEMBERS[0]);
      await advance(1000);
    },
    async run() {
      for (let i = 0; i < 8; i++) {
        // Half the updates are for this member, half for a teammate.
        const id = i % 2 ? LIVE_MEMBERS[1] : LIVE_MEMBERS[0];
        liveRow(id).status = `Reading src/ui/item${i}.ts`;
        if (i % 4 === 0) B.push(id, ...B.round([B.work(i, 2)], stamp(), `Next I look at batch ${i}.`));
        await refreshCaptains();
        await advance(700);
      }
    },
  },
};
