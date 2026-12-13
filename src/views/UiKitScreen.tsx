import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bar, BarChart } from "recharts";
import { BotAvatar } from "../components/BotAvatar";
import { AnchoredMenu, MenuItem, MenuSeparator } from "../components/ContextMenu";
import { GridLoader } from "../components/GridLoader";
import { Symbol } from "../components/Symbol";
import type { SidebarThread } from "../lib/all-projects";
import type { RunningTurn } from "../lib/turn";
import { ThreadList } from "./main/ThreadList";
import { useDialogMotion } from "../components/ui/dialog-motion";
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
  dialogOverlayClass,
  dialogPanelClass,
  menuItemClass,
  menuPanelClass,
} from "../components/ui";
import { bubbleClass, cardClass } from "../components/ui/styles";
import type { ChartConfig } from "../components/ui/chart";

const SECTIONS = [
  { id: "buttons", label: "Buttons" },
  { id: "fields", label: "Fields" },
  { id: "choice", label: "Choice" },
  { id: "nav", label: "Navigation" },
  { id: "threads", label: "Threads" },
  { id: "menu", label: "Right click" },
  { id: "surfaces", label: "Surfaces" },
  { id: "feedback", label: "Feedback" },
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
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogMotion(overlayRef, panelRef);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape" || dialog) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, onClose]);

  return createPortal(
    <div ref={overlayRef} className={`${dialogOverlayClass} z-[70]`} onMouseDown={onClose}>
      <div
        ref={panelRef}
        data-dialog-panel
        role="dialog"
        aria-modal="true"
        aria-label="Components"
        className={`${dialogPanelClass} flex h-[min(820px,88vh)] w-[min(960px,calc(100%-2rem))] overflow-hidden`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <SideNav label="Components">
          <SideNavLabel>Kit</SideNavLabel>
          {SECTIONS.map((section) => (
            <NavItem
              key={section.id}
              on={false}
              label={section.label}
              onClick={() => document.getElementById(`ui-${section.id}`)?.scrollIntoView({ block: "start" })}
            />
          ))}
        </SideNav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line/70 px-4">
            <h2 className="m-0 min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">Components</h2>
            <IconButton label="Close" onClick={onClose}>
              <Symbol name="xmark" className="size-3.5" />
            </IconButton>
          </div>
          <div className="no-scrollbar min-h-0 flex-1 overflow-auto px-6 py-5">
            <div className="mx-auto grid max-w-2xl gap-8">
              <Section id="buttons" title="Buttons">
                <Row>
                  <Button>Default</Button>
                  <Button variant="primary">Primary</Button>
                  <Button variant="danger">Danger</Button>
                  <Button variant="danger-fill">Delete</Button>
                  <Button variant="ghost">Ghost</Button>
                  <Button variant="link">Link</Button>
                  <Button disabled>Disabled</Button>
                  <Button size="sm">Small</Button>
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
                        todoByChat={{}}
                        dimmed={false}
                        onOpen={() => undefined}
                        onArchive={() => undefined}
                        onDelete={() => undefined}
                      />
                    </div>
                  ))}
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

              <Section id="feedback" title="Feedback">
                <div className="flex items-center gap-4 text-muted">
                  <GridLoader label="Loading" />
                  <GridLoader size={16} label="Loading larger" />
                  <BotAvatar seed="twan-agent" />
                  <BotAvatar seed="backrooms" />
                  <BotAvatar seed="raveport" />
                </div>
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
    label: "Running, with a checklist",
    thread: demoThread("edit", "Build a backrooms game", "backrooms-sim"),
    activeId: "",
    workspace: "",
    running: {
      edit: {
        activity: { kind: "editing", path: "src/game.ts" },
        startedAt: THREAD_NOW - 8 * 60_000,
        todo: { done: 2, total: 5 },
      },
    },
    unseen: new Set(),
  },
  {
    label: "On a server",
    thread: demoThread("cloud", "What can you see in this folder", "Apple", {
      server: "studio",
      model: "minimax",
      modelsUsed: ["minimax"],
    }),
    activeId: "",
    workspace: "",
    running: {},
    unseen: new Set(),
  },
];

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

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`ui-${id}`} className="grid gap-3">
      <h3 className="m-0 text-[12px] font-medium tracking-[0.04em] text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>;
}
