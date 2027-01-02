import { IDLE } from "../client/chat-state.ts";
import type { Approval, Captain, Card, Choice, FeedItem, Host, Live, Member, Message, Plan, Run, Tool } from "../protocol/types.ts";
import { demoShot } from "./picture.ts";

export type DemoCaptain = {
  host: string;
  captain: Captain;
  messages: Message[];
  /** Index of the first message in the delivered window. */
  base: number;
  /** How many messages the first window holds. */
  window?: number;
  live: Live;
  members: Member[];
  plan: Plan | null;
  approvals: Approval[];
  choice: Choice | null;
  script?: { text: string; tools: Tool[]; status: string };
  logs: Record<string, Message[]>;
};

export const DEMO_HOSTS: Host[] = [
  { id: "desk", name: "Studio Mac", kind: "desktop", endpoints: ["ws://192.168.1.20:8742/mobile/v1", "ws://100.100.1.10:8742/mobile/v1"], relay: false, key: "demo-desk" },
  { id: "srv", name: "build-server", kind: "server", endpoints: ["ws://100.100.1.20:8742/mobile/v1"], relay: true, key: "demo-srv" },
  { id: "edge", name: "edge-eu", kind: "server", endpoints: [], relay: true, key: "demo-edge" },
  { id: "lab", name: "home-lab", kind: "server", endpoints: ["ws://100.100.1.30:8742/mobile/v1"], relay: false, key: "demo-lab" },
];

const MIN = 60000;
let n = 0;
export const demoId = (p = "m") => `${p}${++n}`;

export const plainFeed = (role: Message["role"]): FeedItem => (role === "user" ? { kind: "user" } : role === "system" ? { kind: "note", detail: "" } : { kind: "captain" });

export function demoRun(m: Member, extra: Partial<Run> = {}): Run {
  return { key: `run-${m.id}`, id: m.id, name: m.name, role: m.role, task: m.goal, resumed: false, by_user: false, later: false, started: true, stands: false, started_at: m.started_at, ended_at: m.ended_at ?? 0, report: "", notes: [], work: { steps: 0, files: 0, additions: 0, deletions: 0, paths: [], checks: [] }, images: [], plan: null, cards: [], ...extra };
}

export function fixtures(now = Date.now()): DemoCaptain[] {
  const ago = (m: number) => now - m * MIN;
  const msg = (role: Message["role"], author: string, text: string, m: number, extra: Partial<Message> = {}): Message => ({ id: demoId(), role, author, text, at: ago(m), feed: plainFeed(role), ...extra });
  const tool = (name: string, label: string, status: Tool["status"] = "done"): Tool => ({ name, label, status });
  const card = (kind: string, title: string, data: object): Card => ({ kind, title, data: { kind, title, ...data } });

  const make = (host: string, c: Partial<Captain> & { id: string; name: string }, rest: Partial<DemoCaptain> = {}): DemoCaptain => ({
    host,
    captain: { project: "Atlas", avatar: "", color: "#346bf1", seed: 7, status: "idle", status_text: "", preview: "", updated_at: ago(30), unread: false, approvals: 0, members_active: 0, ...c },
    messages: [],
    base: 0,
    live: IDLE,
    members: [],
    plan: null,
    approvals: [],
    choice: null,
    logs: {},
    ...rest,
  });
  const member = (id: string, name: string, role: string, status: Member["status"], goal: string, activity: string, start: number, end?: number): Member => ({ id, name, role, status, goal, activity, started_at: ago(start), ended_at: end === undefined ? undefined : ago(end) });

  const cardMsg = (author: string, m: number, c: Card) => msg("captain", author, "", m, { card: c, feed: { kind: "card" } });
  const steps = (author: string, m: number, said: string, tools: Tool[], extra: Partial<Message> = {}, notes: { at: number; text: string }[] = [], trailing = false) =>
    msg("captain", author, said, m, { tools, feed: { kind: "steps", count: tools.length, notes, trailing }, ...extra });
  const team = (m: number, ...runs: Run[]) => msg("member", runs[0].name, runs[0].report || runs[0].task, m, { feed: { kind: "team", runs } });
  const planMsg = (author: string, m: number, plan: Plan, moving = true) => msg("captain", author, plan.title, m, { feed: { kind: "plan", plan, current: true, moving } });
  const event = (author: string, m: number, type: string, label: string, subject: string, trigger = "", detail = "") => msg("system", "System", `${label}: ${subject}`, m, { feed: { kind: "event", type, label, subject, detail, trigger } });
  const work = (n: number, paths: string[], additions: number, deletions: number, check = "212 tests passed") => ({ steps: n, files: paths.length, additions, deletions, paths, checks: check ? [{ kind: "test", ok: true, label: check }] : [] });

  const plan: Plan = {
    title: "Faster checkout",
    steps: [
      { text: "Profile the checkout flow", status: "done", member: "Profiler", member_id: "prof", state: "done" },
      { text: "Cache shipping quotes", status: "done", member: "Quote cache", member_id: "cache", state: "done" },
      { text: "Trim the payment bundle", status: "active", member: "Bundle trim", member_id: "trim", state: "working" },
      { text: "Load test at 2× traffic", status: "active", member: "Load test", member_id: "load", state: "waiting" },
      { text: "Review the changes", status: "todo" },
    ],
  };

  const history: Message[] = [];
  for (let i = 0; i < 30; i++) {
    history.push(msg("user", "You", `Check the nightly report for batch ${i + 1}`, 3000 - i * 60));
    history.push(msg("captain", "Juno", `Batch ${i + 1} looks healthy. No regressions in checkout latency.`, 2995 - i * 60));
  }

  const crew = [
    member("trim", "Bundle trim", "builder", "working", "Split the payment SDK out of the main bundle and lazy-load it on the payment step.", "Splitting checkout/payment.ts", 7),
    member("load", "Load test", "tester", "working", "Replay last Friday's traffic at double volume against staging.", "Waiting for approval", 5),
    member("cache", "Quote cache", "builder", "done", "Add an in-memory cache for shipping quotes.", "Cache shipped behind a flag", 18, 6),
    member("prof", "Profiler", "scout", "done", "Find where time goes in the checkout flow.", "Found three slow paths", 23, 19),
  ];
  const [trim, load, cache, prof] = crew;
  const recent = [
    msg("user", "You", "Checkout feels sluggish. Can you get it under a second?", 24),
    planMsg("Juno", 23, plan),
    team(23, demoRun(prof, { outcome: "done", report: "Shipping quotes take 70% of the time. The payment SDK also loads on every page.", work: work(14, [], 0, 0, "") })),
    msg("captain", "Receipt emails", "", 20, { feed: { kind: "child", id: "kid", task: "Refresh the receipt emails to match the new checkout.", summary: "", phase: "active" } }),
    msg("captain", "Juno", "Shipping quotes were **most of the wait**, so I had them cached.", 18),
    team(18, demoRun(cache, {
      outcome: "done",
      report: "Cache shipped behind the `quote_cache` flag, and `quote_for()` now answers from memory.\n\nQuotes live for five minutes and are keyed by postcode and weight. I checked the shipping step in the browser and it renders without the spinner.\n\nThe flag is off in production until the load test passes.",
      work: work(21, ["src/checkout/quote.ts", "src/checkout/cache.ts", "src/flags.ts"], 148, 32),
      images: [demoShot("cache")],
      cards: [card("stats", "Checkout latency", { stats: [{ label: "p95", value: "1.1s", change: "-38%", tone: "good" }, { label: "Cache hits", value: "91%", tone: "good" }] })],
    })),
    team(7,
      demoRun(trim, { plan: { title: "Trim bundle", steps: [{ text: "Find eager imports", status: "done" }, { text: "Lazy-load the SDK", status: "active" }, { text: "Check express pay", status: "todo" }] }, work: work(9, ["src/checkout/payment.ts"], 40, 12, "") }),
      demoRun(load),
    ),
  ];

  const juno = make(
    "desk",
    { id: "juno", name: "Juno", color: "#7c5cff", seed: 42, status: "needs_you", status_text: "Needs approval to run a migration", preview: "The quote cache cut p95 by 38%.", updated_at: ago(1), unread: true, approvals: 1, members_active: 2 },
    {
      base: history.length,
      window: recent.length,
      plan,
      messages: [...history, ...recent],
      approvals: [{ id: "a1", who: "Load test", member_id: "load", title: "Run a database migration on staging", detail: "npm run migrate -- --env staging", at: ago(1) }],
      script: {
        status: "Reviewing the bundle report",
        text: "The payment SDK is loaded on every page. Splitting it out of the main chunk saves about **180 KB**, so I'm moving it behind the payment step.",
        tools: [tool("read_file", "Read bundle-report.json"), tool("grep", "Find imports of payment-sdk", "running")],
      },
      members: crew,
      logs: {
        trim: [
          msg("captain", "Juno", "Keep the express pay button on the cart page working.", 7),
          msg("member", "Bundle trim", "The SDK is imported eagerly in two places. I'm replacing both with a dynamic import.", 4, { tools: [tool("grep", "Find imports of payment-sdk"), tool("edit_file", "Edit checkout/payment.ts")] }),
          msg("member", "Bundle trim", "", 3, { card: card("files", "Changed files", { files: [{ path: "src/checkout/payment.ts", note: "Lazy import" }, { path: "vite.config.ts", note: "Separate chunk" }] }) }),
        ],
        cache: [msg("member", "Quote cache", "The shipping step renders without the spinner.", 7, { tools: [tool("browser_screenshot", "Take a screenshot")], images: [demoShot("cache")] })],
      },
    },
  );

  const tpl = member("tpl", "Templates", "builder", "working", "Update receipt templates.", "Editing receipt.html", 12);
  const kid = make(
    "desk",
    { id: "kid", name: "Receipt emails", color: "#e8548a", seed: 11, status: "working", status_text: "Rewriting templates", parent_id: "juno", child_phase: "active", updated_at: ago(3), members_active: 1 },
    {
      messages: [
        msg("captain", "Juno", "Refresh the receipt emails to match the new checkout.", 20, { feed: { kind: "brief", id: "juno" } }),
        msg("captain", "Receipt emails", "On it. Three templates to update.", 19),
        team(12, demoRun(tpl, { work: work(6, ["emails/receipt.html"], 30, 22, "") })),
      ],
      script: { status: "Updating templates", text: "Two of three templates now use the new layout.", tools: [tool("edit_file", "Edit emails/receipt.html", "running")] },
      members: [tpl],
    },
  );

  const orion = make(
    "srv",
    { id: "orion", name: "Orion", project: "Billing", color: "#e8a030", seed: 5, status: "needs_you", status_text: "Which invoices should be backfilled?", updated_at: ago(12), unread: true },
    {
      messages: [
        msg("user", "You", "Some invoices are missing tax lines. Look into it.", 50),
        steps("Orion", 30, "Ran 1 search, checked git", [tool("grep", "Find tax line writes"), tool("git_log", "Read history of tax.go")], {}, [{ at: 1, text: "The rounding code changed recently." }]),
        msg("captain", "Orion", "The rounding change on the 3rd dropped tax lines for EU customers.", 14),
        cardMsg("Orion", 14, card("findings", "Billing issues", {
          action: "Fix",
          after: "open",
          findings: [
            { title: "Tax lines dropped for EU invoices", severity: "high", detail: "Rounding to zero removes the line.", path: "billing/tax.go:88" },
            { title: "No alert on empty tax totals", severity: "medium" },
            { title: "Stale currency table", severity: "low" },
          ],
        })),
        msg("captain", "Orion", "Which invoices should I backfill?", 12, { feed: { kind: "captain", ask: { id: "q1", open: true, answered: false, picked: [] } } }),
      ],
      choice: { id: "q1", question: "Which invoices should I backfill?", multiple: true, recommended: "Open invoices", options: [{ label: "Open invoices", detail: "128 invoices" }, { label: "Paid this month", detail: "342 invoices, credit notes needed" }, { label: "Drafts only" }] },
    },
  );

  const bench = member("bench", "Bench", "tester", "working", "Compare throughput before and after.", "Running pgbench", 15);
  const upgrade: Plan = { title: "Driver upgrade", steps: [{ text: "Bump the driver", status: "done" }, { text: "Compare throughput", status: "active", member: "Bench", member_id: "bench", state: "working" }, { text: "Open a pull request", status: "todo" }] };
  const vega = make(
    "srv",
    { id: "vega", name: "Vega", project: "Billing", color: "#26b0c4", seed: 99, status: "working", status_text: "Upgrading Postgres drivers", updated_at: ago(4), members_active: 1 },
    {
      messages: [
        msg("user", "You", "Upgrade the Postgres driver and compare throughput.", 28),
        planMsg("Vega", 27, upgrade),
        cardMsg("Vega", 20, card("chart", "Throughput", { chart: "bar", unit: "k/s", note: "Steady gains after the pool change.", points: [{ label: "Mon", value: 12 }, { label: "Tue", value: 14 }, { label: "Wed", value: 13 }, { label: "Thu", value: 18 }, { label: "Fri", value: 21 }, { label: "Sat", value: 24 }] })),
        team(15, demoRun(bench, { work: work(8, [], 0, 0, "") })),
        steps("Vega", 4, "Looked at 1 file, ran 1 command", [tool("read_file", "Read bench results"), tool("run_command", "Run pgbench", "running")], {}, [], true),
      ],
      plan: upgrade,
      members: [bench],
      script: { status: "Comparing results", text: "Throughput is up about 15% with the new pool settings.", tools: [tool("run_command", "Run pgbench", "running")] },
    },
  );

  const writer = member("writer", "Writer", "builder", "done", "Write endpoint pages.", "Wrote 12 pages", 138, 100);
  const lyra = make(
    "desk",
    { id: "lyra", name: "Lyra", color: "#2ea870", seed: 3, preview: "Docs for the new search API are published.", updated_at: ago(95), unread: true },
    {
      messages: [
        msg("system", "System", "Routine “Weekly docs check” started", 300, { feed: { kind: "note", detail: "Look for stale pages in docs/." } }),
        msg("user", "You", "Document the new search API.", 140),
        team(138, demoRun(writer, { outcome: "done", report: "Wrote 12 endpoint pages.", work: work(30, ["docs/search/index.md", "docs/search/query.md"], 420, 18, "Docs build passed"), cards: [card("chart", "Docs coverage", { chart: "line", unit: "%", points: [{ label: "W1", value: 61 }, { label: "W2", value: 64 }, { label: "W3", value: 72 }, { label: "W4", value: 80 }, { label: "W5", value: 93 }] })] })),
        steps("Lyra", 98, "Ran 1 command, opened a page", [tool("run_command", "Start the docs preview"), tool("browser_screenshot", "Take a screenshot")], { images: [demoShot()] }),
        event("Lyra", 96, "routine", "Routine", "Docs link check", "Every Monday"),
        msg("captain", "Lyra", "## Search docs are live\n\n- Added **12** endpoint pages\n- Fixed broken links in `docs/search/`\n\n> Examples now run in CI.", 95, { suggestions: ["Open a pull request", "Show me the changelog"] }),
      ],
      members: [writer],
    },
  );

  const dep = member("dep", "Deployer", "builder", "failed", "Deploy the CDN config.", "Health check timed out", 219, 201);
  const nova = make(
    "edge",
    { id: "nova", name: "Nova", project: "Infrastructure", color: "#ff7040", seed: 21, status: "error", status_text: "Deploy failed: health check timed out", updated_at: ago(200) },
    {
      messages: [
        msg("user", "You", "Roll out the new CDN config.", 220),
        team(219, demoRun(dep, { outcome: "failed", report: "The health check timed out after 120 seconds.", work: { ...work(7, ["cdn/config.yaml"], 12, 4, ""), checks: [{ kind: "test", ok: false, label: "Smoke test failed" }] } })),
        msg("captain", "Nova", "Roll back CDN", 201, { feed: { kind: "macro", what: "run", id: "mac1", name: "Roll back CDN", status: "done", reason: "", description: "", error: "", started_at: ago(201), ended_at: ago(200.2), approval_id: "", steps: [{ title: "Restore previous config", status: "done", ms: 8000, error: "" }, { title: "Purge edge cache", status: "done", ms: 40000, error: "" }] } }),
        msg("system", "TwanAgent", "The provider stopped responding before Nova could finish.", 200, { feed: { kind: "captain", failed: true, retry: "Please try that again." } }),
      ],
      members: [dep],
    },
  );

  const sol = make(
    "desk",
    { id: "sol", name: "Sol", project: "Infrastructure", color: "#346bf1", seed: 64, preview: "Nothing unusual overnight.", updated_at: ago(600) },
    { messages: [msg("captain", "Sol", "Nothing unusual overnight. All 14 services are green.", 600)] },
  );

  return [juno, kid, orion, vega, lyra, nova, sol];
}
