// Real notifications and a real Live Activity, staged with demo captains.
import { notices } from "../alerts/coalesce.ts";
import { categoryOf, phaseOf, type CaptainEvent, type EventKind } from "../alerts/events.ts";
import { LiveSink, type LiveCenter } from "../alerts/live-sink.ts";
import type { NoticeCenter } from "../alerts/notifier.ts";
import { detailOf, memoryDisk, type Activity, type Frame } from "../alerts/pipeline.ts";
import type { Captain, Plan } from "../protocol/types.ts";
import { fixtures } from "./fixtures.ts";

export type DemoAlert = "notify" | "live" | "livesolo" | "liveask" | "livedone";
export type DemoStage = { center: NoticeCenter; live: LiveCenter | null; ask(): Promise<string> };

const MIN = 60000;
let running: LiveSink | null = null;
let turn = 0;

const find = (id: string) => fixtures().find((f) => f.captain.id === id)!;

function event(id: string, kind: EventKind, text: string): CaptainEvent {
  const f = find(id);
  return { id: `demo:${Date.now()}`, kind, category: categoryOf(kind), hostId: f.host, captainId: id, name: f.captain.name, project: f.captain.project, text, count: kind === "approval" ? 1 : 0, at: Date.now(), mine: true };
}

const NEWS: [string, EventKind, string][] = [
  ["lyra", "reply", "The search docs are live. I added 12 endpoint pages and fixed the broken links."],
  ["juno", "approval", "Load test: Run a database migration on staging"],
  ["orion", "findings", "Tax lines dropped for EU invoices, and 2 more"],
  ["nova", "failure", "The provider stopped responding before the deploy finished."],
];

const PLAN: Plan = {
  title: "Checkout speed",
  steps: [
    { text: "Measure checkout load time", status: "done" },
    { text: "Cache shipping quotes", status: "done" },
    { text: "Trim the payment bundle", status: "active" },
    { text: "Load test on staging", status: "todo" },
  ],
};

function act(id: string, ago: number, more: Partial<Captain> = {}, plan: Plan | null = null, mine = false): Activity {
  const f = find(id);
  const captain: Captain = { ...f.captain, status: "working", approvals: 0, ...more };
  return { hostId: f.host, captain, phase: phaseOf(captain), online: true, since: Date.now() - ago, mine, progress: 0, plan, detail: detailOf({ live: f.live, members: [] }) };
}

const frame = (captains: Activity[], events: CaptainEvent[] = []): Frame => ({ at: Date.now(), captains, events, settled: [], ended: [], caughtUp: false, listed: ["desk", "srv"] });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function stopDemoLive() {
  const s = running;
  running = null;
  await s?.reset();
}

/** Returns what to tell the user. */
export async function demoAlert(kind: DemoAlert, stage: DemoStage): Promise<string> {
  if (kind === "notify") {
    let p: string = await stage.center.permission();
    if (p === "undetermined") p = await stage.ask();
    if (p !== "granted") return "Notifications are blocked in iOS Settings.";
    const [id, k, text] = NEWS[turn++ % NEWS.length];
    for (const n of notices([event(id, k, text)], Date.now(), new Map())) await stage.center.post(n);
    return "Notification sent.";
  }
  const center = stage.live;
  if (!center) return "This build has no Live Activity.";
  if (!center.enabled()) return "Live Activities are off in iOS Settings.";
  await stopDemoLive();
  // A finished one stays up here, so it can be looked at.
  const sink = new LiveSink({ center: { ...center, end: (s, linger) => center.end(s, s ? Math.max(linger, 5 * MIN) : 0) }, disk: memoryDisk(), owner: "demo-live", on: () => true });
  running = sink;
  sink.presence({ foreground: true, viewing: null });

  const juno = act("juno", 12 * MIN + 18000, { status_text: "Reviewing the bundle report" }, PLAN, true);
  const vega = act("vega", 4 * MIN + 5000);
  if (kind === "livesolo") await sink.frame(frame([act("vega", 4 * MIN + 5000, {}, null, true)]));
  else await sink.frame(frame(kind === "live" ? [juno, vega, act("lyra", 2 * MIN)] : [juno]));
  if (!sink.showing) return "iOS didn't start the Live Activity.";

  if (kind === "liveask") {
    await wait(1200);
    const asking = act("juno", 0, { status: "needs_you", approvals: 1, news: { id: "", kind: "reply", text: "", at: 0, ask: { id: "a1", kind: "approval", text: "Run a database migration on staging" } } }, PLAN);
    await sink.frame(frame([asking]));
  }
  if (kind === "livedone") {
    await wait(1200);
    sink.presence({ foreground: false, viewing: null });
    const done = act("juno", 0, { status: "idle", members_active: 0 }, { ...PLAN, steps: PLAN.steps.map((s) => ({ ...s, status: "done" as const })) });
    await sink.frame(frame([done], [event("juno", "finished", "Checkout loads 38% faster and the load test passed.")]));
  }
  return "Live Activity started. Leave the app to see it.";
}
