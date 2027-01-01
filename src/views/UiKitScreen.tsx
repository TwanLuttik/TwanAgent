import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bar, BarChart } from "recharts";
import { ActivityStatus } from "../components/ChatTranscript";
import { AnchoredMenu, MenuItem, MenuSeparator } from "../components/ContextMenu";
import { CaptainNoticeSamples } from "../components/captain/CaptainNotice";
import { GridLoader } from "../components/GridLoader";
import { Spinner } from "../components/ui/spinner";
import { Symbol } from "../components/Symbol";
import { Composer } from "../components/Composer";
import { DictationPreview } from "../components/composer/DictationBar";
import { SAMPLE_CHAT_ID, appendCommandOutput, clearCommandRunsForChat, noteCommandStream, startCommandRun, watchCommandRun } from "../lib/command-run";
import { PastePopup } from "../components/PastePopup";
import { forgetSeenToolSignature, ToolTrail } from "../components/ToolTrail";
import type { SidebarThread } from "../lib/all-projects";
import type { PasteBlock } from "../lib/paste";
import type { Model } from "../lib/tauri";
import type { RunningTurn } from "../lib/turn";
import { publishWorktreeList } from "../lib/worktree";
import { isMacOS, isWindows, WindowButtons } from "../components/WindowButtons";
import { ThreadList } from "./main/ThreadList";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "../components/ui/chart";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Field,
  IconButton,
  Input,
  ListButton,
  NavItem,
  OptionSelect,
  Segmented,
  SideNav,
  SideNavLabel,
  Switch,
  Textarea,
  menuItemClass,
  menuPanelClass,
} from "../components/ui";
import type { PopupPoint, PopupRect } from "../components/ui/popup";
import { bubbleClass, cardClass } from "../components/ui/styles";
import type { ChartConfig } from "../components/ui/chart";

const SECTIONS = [
  { id: "buttons", label: "Buttons", group: "Controls" },
  { id: "fields", label: "Fields", group: "Controls" },
  { id: "choice", label: "Choice", group: "Controls" },
  { id: "nav", label: "Navigation", group: "Chrome" },
  { id: "surfaces", label: "Surfaces", group: "Chrome" },
  { id: "menu", label: "Right click", group: "Chrome" },
  { id: "threads", label: "Threads", group: "Chat" },
  { id: "activity", label: "Activity", group: "Chat" },
  { id: "composer", label: "Composer", group: "Chat" },
  { id: "popup", label: "Pasted text", group: "Chat" },
  { id: "feedback", label: "Feedback", group: "Status" },
] as const;

const PROJECTS = [
  { value: "twan", label: "TwanAgent" },
  { value: "backrooms", label: "backrooms-sim" },
  { value: "rave", label: "raveport-monorepo" },
];

const CHART: ChartConfig = {
  runs: { label: "Runs", color: "var(--color-accent)" },
};

const CHART_ROWS = [
  { day: "Mon", runs: 4 },
  { day: "Tue", runs: 7 },
  { day: "Wed", runs: 3 },
  { day: "Thu", runs: 9 },
  { day: "Fri", runs: 6 },
];

/** Every shared control, on one screen. Open it from the sidebar. */
export function UiKitScreen({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("North");
  const [notes, setNotes] = useState("A short note.");
  const [project, setProject] = useState("twan");
  const [mode, setMode] = useState<"ask" | "plan">("ask");
  const [on, setOn] = useState(true);
  const [nav, setNav] = useState("general");
  const [row, setRow] = useState("one");
  const [dialog, setDialog] = useState(false);
  const [active, setActive] = useState<(typeof SECTIONS)[number]["id"]>(SECTIONS[0].id);
  const scrollerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || dialog || document.querySelector("[data-popup]")) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, onClose]);

  useEffect(() => {
    const root = scrollerRef.current;
    if (!root) return;
    const nodes = SECTIONS.map((section) => document.getElementById(`ui-${section.id}`)).filter(
      (node): node is HTMLElement => node != null,
    );
    const seen = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          seen.set(entry.target.id, entry.isIntersecting ? entry.intersectionRatio : 0);
        }
        let best = "";
        let score = 0;
        for (const [id, ratio] of seen) {
          if (ratio > score) {
            score = ratio;
            best = id;
          }
        }
        if (!best.startsWith("ui-")) return;
        setActive(best.slice(3) as (typeof SECTIONS)[number]["id"]);
      },
      { root, rootMargin: "-8% 0px -55% 0px", threshold: [0, 0.2, 0.45, 0.7] },
    );
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, []);

  function showSection(id: (typeof SECTIONS)[number]["id"]) {
    setActive(id);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById(`ui-${id}`)?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }

  return createPortal(
    <div className="ui-kit-screen settings-page fixed inset-0 z-[70] flex flex-col bg-canvas text-ink" role="region" aria-label="Components">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-line/70 pr-3 pl-1" data-tauri-drag-region>
        {isMacOS() ? <WindowButtons /> : null}
        <div className="min-w-0 px-3">
          <h2 className="m-0 truncate text-[15px] font-semibold text-ink">Components</h2>
        </div>
        <p className="m-0 hidden min-w-0 flex-1 truncate text-[12px] text-muted sm:block">
          Hover each control. Background and border should ease, not snap.
        </p>
        <div className="min-w-0 flex-1 sm:hidden" data-tauri-drag-region />
        <IconButton label="Close" onClick={onClose}>
          <Symbol name="xmark" className="size-3.5" />
        </IconButton>
        {isWindows() ? <WindowButtons /> : null}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1">
        <SideNav label="Components">
          {SECTIONS.map((section, index) => {
            const groupStart = index === 0 || SECTIONS[index - 1]?.group !== section.group;
            return (
              <div key={section.id}>
                {groupStart ? <SideNavLabel>{section.group}</SideNavLabel> : null}
                <NavItem on={active === section.id} label={section.label} onClick={() => showSection(section.id)} />
              </div>
            );
          })}
        </SideNav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div ref={scrollerRef} className="no-scrollbar min-h-0 flex-1 overflow-auto px-8 py-8">
            <div className="mx-auto grid w-full max-w-3xl gap-10">
              <Section id="buttons" title="Buttons">
                <Row>
                  <Button>Default</Button>
                  <Button variant="primary">Primary</Button>
                  <Button variant="danger">Danger</Button>
                  <Button variant="danger-fill">Delete</Button>
                  <Button variant="ghost">Ghost</Button>
                  <Button variant="link">Link</Button>
                  <Button disabled>Disabled</Button>
                  <Button size="sm">Manage</Button>
                </Row>
                <Row>
                  <Button variant="toolbar">Toolbar</Button>
                  <Button variant="toolbar-danger">Remove</Button>
                  <IconButton label="Add" tone="quiet">
                    <Symbol name="plus" className="size-3.5" />
                  </IconButton>
                  <IconButton label="Selected" tone="selected">
                    <Symbol name="checkmark" className="size-3.5" />
                  </IconButton>
                  <IconButton label="Accent" tone="accent">
                    <Symbol name="arrow.up" className="size-3.5" />
                  </IconButton>
                </Row>
              </Section>

              <Section id="fields" title="Fields">
                <Field label="Name">
                  <Input value={name} onChange={(event) => setName(event.target.value)} />
                </Field>
                <Field label="Notes" hint="A second line under the field.">
                  <Textarea value={notes} rows={3} onChange={(event) => setNotes(event.target.value)} />
                </Field>
                <Field label="Project">
                  <OptionSelect label="Project" value={project} options={PROJECTS} onValueChange={setProject} />
                </Field>
              </Section>

              <Section id="choice" title="Choice">
                <div className="flex flex-wrap items-center gap-4">
                  <Segmented
                    label="Mode"
                    value={mode}
                    options={[
                      { id: "ask", label: "Ask" },
                      { id: "plan", label: "Plan" },
                    ]}
                    onChange={setMode}
                  />
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => setOn((value) => !value)}
                    className="flex items-center gap-2 text-[13px] text-ink"
                  >
                    <Switch on={on} />
                    Notifications
                  </button>
                </div>
                <div className="grid gap-0.5">
                  <ListButton selected={row === "one"} onClick={() => setRow("one")}>
                    First row
                  </ListButton>
                  <ListButton selected={row === "two"} onClick={() => setRow("two")}>
                    Second row
                  </ListButton>
                </div>
              </Section>

              <Section id="nav" title="Navigation">
                <div className="grid max-w-xs gap-0.5 rounded-[12px] bg-sidebar p-2">
                  <SideNavLabel>Settings</SideNavLabel>
                  <NavItem on={nav === "general"} label="General" onClick={() => setNav("general")} />
                  <NavItem on={nav === "voice"} label="Voice" onClick={() => setNav("voice")} />
                </div>
              </Section>

              <Section id="surfaces" title="Surfaces">
                <div className={`${cardClass} px-3 py-2.5 text-[13px] text-ink`}>Card on the panel step.</div>
                <div className={`${bubbleClass} px-3 py-2.5 text-[13px] text-ink`}>Message bubble.</div>
                <div className={`${menuPanelClass} w-48`}>
                  <button type="button" className={menuItemClass}>
                    Rename
                  </button>
                  <button type="button" className={menuItemClass}>
                    Duplicate
                  </button>
                </div>
                <Button onClick={() => setDialog(true)}>Open dialog</Button>
              </Section>

              <Section id="menu" title="Right click">
                <RightClickSample />
              </Section>

              <Section id="threads" title="Threads">
                <div className="grid max-w-sm gap-3 rounded-[12px] bg-sidebar p-2">
                  {THREAD_SAMPLES.map((sample) => (
                    <div key={sample.label} className="grid gap-1">
                      <p className="m-0 px-2 text-[11px] text-muted">{sample.label}</p>
                      <ThreadList
                        threads={[sample.thread]}
                        activeId={sample.activeId}
                        openingId=""
                        workspace={sample.workspace}
                        runningTurns={sample.running}
                        unseenIds={sample.unseen}
                        dimmed={false}
                        onOpen={() => undefined}
                        onArchive={() => undefined}
                        onDelete={() => undefined}
                      />
                    </div>
                  ))}
                </div>
              </Section>

              <Section id="activity" title="Activity">
                <FinishedWorkSamples />
                <p className="m-0 text-[11px] text-muted">While a turn is running</p>
                <RunningActivitySample />
              </Section>

              <Section id="composer" title="Composer">
                <CommandSampleControls />
                <ComposerSample />
                <DictationPreview preview={{ settled: "Open the settings page and", pending: "fix the login button" }} />
              </Section>

              <Section id="popup" title="Pasted text">
                <PopupSample />
              </Section>

              <Section id="feedback" title="Feedback">
                <div className="flex items-center gap-4 text-muted">
                  <GridLoader label="Loading" />
                  <GridLoader size={16} label="Loading larger" />
                  <Spinner label="Loading" className="size-4 text-accent" />
                </div>
                <CaptainNoticeSamples />
                <ChartContainer config={CHART} className="aspect-auto h-40 w-full">
                  <BarChart data={CHART_ROWS}>
                    <Bar dataKey="runs" fill="var(--color-runs)" radius={4} />
                    <ChartTooltip content={<ChartTooltipContent />} />
                  </BarChart>
                </ChartContainer>
              </Section>
            </div>
          </div>
        </div>
        {dialog ? (
          <Dialog label="Sample dialog" onClose={() => setDialog(false)}>
            <DialogTitle>Sample dialog</DialogTitle>
            <DialogDescription>Padding, title, and actions share this shell.</DialogDescription>
            <DialogFooter>
              <Button onClick={() => setDialog(false)}>Close</Button>
              <Button variant="primary" onClick={() => setDialog(false)}>
                Done
              </Button>
            </DialogFooter>
          </Dialog>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

const THREAD_NOW = Date.now();

function demoThread(id: string, title: string, project: string, extra: Partial<SidebarThread> = {}): SidebarThread {
  return {
    id,
    title,
    path: `/demo/${id}`,
    project,
    branch: "",
    updatedAt: new Date(THREAD_NOW - 3 * 86_400_000).toISOString(),
    preview: "",
    model: "grok-4",
    modelsUsed: ["grok-4"],
    server: "",
    ...extra,
  };
}

const THREAD_SAMPLES: {
  label: string;
  thread: SidebarThread;
  activeId: string;
  workspace: string;
  running: Record<string, RunningTurn>;
  unseen: ReadonlySet<string>;
}[] = [
  {
    label: "Idle, on this Mac",
    thread: demoThread("idle", "What's the weather today", "Apple"),
    activeId: "",
    workspace: "",
    running: {},
    unseen: new Set(),
  },
  {
    label: "Selected",
    thread: demoThread("open", "What projects matter", "Grouped-test", { branch: "main" }),
    activeId: "open",
    workspace: "/demo/open",
    running: {},
    unseen: new Set(),
  },
  {
    label: "Unseen reply",
    thread: demoThread("fresh", "Ping", "raveport-monorepo", { model: "gpt-5", modelsUsed: ["gpt-5"] }),
    activeId: "",
    workspace: "",
    running: {},
    unseen: new Set(["fresh"]),
  },
  {
    label: "Running",
    thread: demoThread("run", "Spawn a sub agent to review the code", "TwanAgent", {
      model: "claude-sonnet",
      modelsUsed: ["claude-sonnet"],
    }),
    activeId: "",
    workspace: "",
    running: {
      run: { activity: { kind: "thinking" }, startedAt: THREAD_NOW - 75_000 },
    },
    unseen: new Set(),
  },
  {
    label: "Running, editing a file",
    thread: demoThread("edit", "Build a backrooms game", "backrooms-sim"),
    activeId: "",
    workspace: "",
    running: {
      edit: {
        activity: { kind: "editing", path: "src/game.ts" },
        startedAt: THREAD_NOW - 8 * 60_000,
      },
    },
    unseen: new Set(),
  },
  {
    label: "On a server",
    thread: demoThread("cloud", "What can you see in this folder", "Apple", {
      server: "studio",
      model: "MiniMax-M4",
      modelsUsed: ["MiniMax-M4"],
    }),
    activeId: "",
    workspace: "",
    running: {},
    unseen: new Set(),
  },
];

/** Last three stay on the line. The rest fold under "earlier", as in a live turn. */
const RUNNING_TOOL_LABELS = [
  ...Array.from({ length: 33 }, (_, index) => `Read src/earlier-${index}.ts`),
  "Search BITGO_API_URL|bitgo-test",
  "Find 1 pattern",
  "Read packages/bitgo-test/src/cli.ts",
];

/** One at a time, so each arrival pushes the oldest visible line under "earlier". */
const INCOMING_TOOLS = [
  "Edit packages/bitgo-test/src/cli.ts",
  "Run bun test",
  "Read packages/bitgo-test/src/client.ts",
  "Search custody",
  "Write packages/bitgo-test/src/notes.ts",
];

const INCOMING_EVERY_MS = 1100;

const COMPOSER_WORKSPACE = "/demo/e-platform";

const COMPOSER_MODELS: Model[] = [
  {
    id: "grok-4.7",
    name: "Grok 4.7",
    provider: "xai",
    efforts: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    context_window: 256_000,
    context_windows: [128_000, 256_000, 1_000_000],
  },
];

/** The chat composer: model, context, effort, permissions, plan, and the checkout under it. */
function ComposerSample() {
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState("grok-4.7");
  const [effort, setEffort] = useState("high");
  const [contextWindow, setContextWindow] = useState(256_000);
  const [permission, setPermission] = useState("approve-all");
  const [planMode, setPlanMode] = useState<"off" | "pending" | "on">("off");
  useEffect(() => {
    publishWorktreeList(COMPOSER_WORKSPACE, [
      { path: COMPOSER_WORKSPACE, branch: "main", bare: false, detached: false, main: true },
    ]);
    return () => publishWorktreeList(COMPOSER_WORKSPACE, []);
  }, []);
  return (
    <Composer
      draft={draft}
      onDraft={setDraft}
      onSend={() => setDraft("")}
      busy={false}
      ready
      placeholder="Message Grok…"
      workspace={COMPOSER_WORKSPACE}
      showProject={false}
      showWorkspaceName
      onOpenWorktree={() => undefined}
      onCreateWorktree={() => undefined}
      onOpenFolder={() => undefined}
      models={COMPOSER_MODELS}
      model={model}
      onModel={setModel}
      effort={effort}
      onEffort={setEffort}
      contextWindow={contextWindow}
      onContextWindow={setContextWindow}
      permission={permission}
      onPermission={setPermission}
      planMode={planMode}
      onPlanMode={setPlanMode}
      compact
      onDictate={async () => null}
      commandChatId={SAMPLE_CHAT_ID}
    />
  );
}

let sampleCommand = 0;

/** Drives the command card above the sample composer. */
function CommandSampleControls() {
  const timers = useRef<number[]>([]);
  const current = useRef("");
  const end = (state: string) =>
    noteCommandStream(SAMPLE_CHAT_ID, {
      kind: "command-exit",
      text: "",
      tool: { id: current.current, name: "run_command", arguments: state },
    });
  useEffect(
    () => () => {
      timers.current.forEach((id) => window.clearTimeout(id));
      clearCommandRunsForChat(SAMPLE_CHAT_ID);
    },
    [],
  );
  function start(command: string, label: string, lines: string[], state?: string) {
    const id = `ui-kit-command-${++sampleCommand}`;
    current.current = id;
    startCommandRun({ id, chatId: SAMPLE_CHAT_ID, command, label, description: label });
    lines.forEach((line, index) => {
      timers.current.push(window.setTimeout(() => appendCommandOutput(id, `${line}\n`), 400 * (index + 1)));
    });
    if (state) end(state);
  }
  const lines = Array.from({ length: 20 }, (_, index) => ` \u001b[32m✓\u001b[0m suite ${index + 1} passed (12ms)`);
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" onClick={() => start("npm test -- --run src/lib", "Run unit tests", lines)}>
        Run command
      </Button>
      <Button size="sm" onClick={() => start("npm run dev &", "Start dev server", ["ready in 240ms", "http://localhost:5173"], "background")}>
        Background
      </Button>
      <Button size="sm" onClick={() => end("exit:0")}>Finish</Button>
      <Button
        size="sm"
        onClick={() => {
          watchCommandRun(current.current, true);
          end("exit:1");
        }}
      >
        Fail
      </Button>
      <Button size="sm" onClick={() => clearCommandRunsForChat(SAMPLE_CHAT_ID)}>Clear</Button>
    </div>
  );
}

const FINISHED_LABELS = [
  ...Array.from({ length: 10 }, (_, index) => `Read src/file-${index}.ts`),
  "Write src/notes.ts",
  ...Array.from({ length: 8 }, (_, index) => `Search query ${index}`),
  ...Array.from({ length: 21 }, (_, index) => `Run bun test ${index}`),
  "List .",
  "Web search: rust fmt",
  "Skill brainstorming",
  "Git status",
  "Diff",
  "Chat notes",
  "MCP server",
  "Create chat",
];

function fileChange(path: string, additions: number, deletions = 0) {
  const name = path.split("/").pop() ?? path;
  return {
    path,
    name,
    additions,
    deletions,
    added: additions > 0 ? ["const next = true;"] : [],
    removed: deletions > 0 ? ["const prev = false;"] : [],
  };
}

/** The folded line a finished turn leaves behind. Click it to open the calls. */
function FinishedWorkSamples() {
  const busyDetails = FINISHED_LABELS.map((label) => (label.startsWith("Write ") ? fileChange("src/notes.ts", 68) : null));
  return (
    <div className="grid max-w-md gap-3">
      <WorkSample label="Finished turn">
        <ToolTrail labels={FINISHED_LABELS} details={busyDetails} live={false} expanded={false} />
      </WorkSample>
      <WorkSample label="Edits, with lines removed">
        <ToolTrail
          labels={["Edit src/App.tsx", "Read src/main.tsx"]}
          details={[fileChange("src/App.tsx", 12, 4), null]}
          live={false}
          expanded={false}
        />
      </WorkSample>
      <WorkSample label="One file">
        <ToolTrail labels={["Read README.md"]} live={false} expanded={false} />
      </WorkSample>
    </div>
  );
}

function WorkSample({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <p className="m-0 px-1 text-[11px] text-muted">{label}</p>
      <div className="rounded-[12px] bg-sidebar px-3 py-3">{children}</div>
    </div>
  );
}

function RunningActivitySample() {
  const [startedAt] = useState(() => Date.now() - (3 * 60 + 4) * 1000);
  const [step, setStep] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setStep((value) => value + 1), INCOMING_EVERY_MS);
    return () => window.clearInterval(id);
  }, []);
  // A beat on the resting lines, then the new calls, then the same picture again.
  const period = INCOMING_TOOLS.length + 1;
  const round = Math.floor(step / period);
  const extra = step % period;
  const conversationId = `ui-kit-running-${round}`;
  useEffect(() => () => forgetSeenToolSignature(conversationId), [conversationId]);
  const labels = extra === 0 ? RUNNING_TOOL_LABELS : [...RUNNING_TOOL_LABELS, ...INCOMING_TOOLS.slice(0, extra)];
  return (
    <div className="max-w-md rounded-[12px] bg-sidebar px-3 py-3">
      <ToolTrail labels={labels} live expanded={false} conversationId={conversationId} />
      <ActivityStatus label="Waiting for the model" startedAt={startedAt} stepAt={startedAt + 170_000} />
    </div>
  );
}

function RightClickSample() {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);
  return (
    <div
      className="grid max-w-sm place-items-center rounded-[12px] border border-dashed border-line/80 bg-sidebar px-4 py-8 text-[13px] text-muted"
      onContextMenu={(event) => {
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      Right-click here
      {menu ? (
        <AnchoredMenu x={menu.x} y={menu.y} zIndex={100} label="Sample">
          <MenuItem onClick={() => setMenu(null)}>Rename</MenuItem>
          <MenuItem onClick={() => setMenu(null)}>Duplicate</MenuItem>
          <MenuSeparator />
          <MenuItem danger onClick={() => setMenu(null)}>
            Delete
          </MenuItem>
        </AnchoredMenu>
      ) : null}
    </div>
  );
}

const POPUP_SAMPLE: PasteBlock = {
  id: "7a218f26",
  text: `diff --git a/src/components/PastePopup.tsx b/src/components/PastePopup.tsx
--- a/src/components/PastePopup.tsx
+++ b/src/components/PastePopup.tsx
@@
+export function PastePopup({ paste, point, anchor, onClose }) {
+  // the same popup the composer opens for a #pasted chip
+}
`,
};

function PopupSample() {
  const trigger = useRef<HTMLButtonElement>(null);
  const [paste, setPaste] = useState(POPUP_SAMPLE);
  const [hit, setHit] = useState<{ point: PopupPoint; anchor: PopupRect } | null>(null);
  useEffect(() => {
    if (!hit) return;
    function onDoc(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target || trigger.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-popup]")) return;
      setHit(null);
    }
    document.addEventListener("mousedown", onDoc, true);
    return () => document.removeEventListener("mousedown", onDoc, true);
  }, [hit]);
  return (
    <div className="grid max-w-sm place-items-center rounded-[12px] border border-dashed border-line/80 bg-sidebar px-4 py-8">
      <button
        ref={trigger}
        type="button"
        className="rounded-[3px] bg-ok/15 px-1.5 py-0.5 font-mono text-[13px] text-ok"
        onClick={(event) => {
          if (hit) {
            setHit(null);
            return;
          }
          const box = event.currentTarget.getBoundingClientRect();
          setHit({
            point: event.detail === 0 ? { x: box.left, y: box.bottom } : { x: event.clientX, y: event.clientY },
            anchor: { left: box.left, top: box.top, right: box.right, bottom: box.bottom },
          });
        }}
      >
        #pasted-{paste.id}
      </button>
      {hit ? (
        <PastePopup
          key={paste.id}
          paste={paste}
          point={hit.point}
          anchor={hit.anchor}
          onClose={() => setHit(null)}
          onFlatten={() => setHit(null)}
          onSave={(text) => {
            setPaste((current) => ({ ...current, text }));
            setHit(null);
          }}
        />
      ) : null}
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`ui-${id}`} className="grid scroll-mt-6 gap-3">
      <h3 className="m-0 text-[12px] font-medium tracking-[0.04em] text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}
