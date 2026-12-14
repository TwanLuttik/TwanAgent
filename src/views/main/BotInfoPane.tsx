import { useEffect, useState } from "react";
import { BotAvatar } from "../../components/BotAvatar";
import { GridLoader } from "../../components/GridLoader";
import { OptionSelect } from "../../components/ui";
import { moveBot } from "../../lib/tauri";
import { machineChoices, moveBlocked, upsertBotHome, type BotMachine, type DesktopBot } from "../../lib/bot-homes";
import { botPaneTasks, botThreadItems, type BotPaneTask, type BotTaskStatus } from "../../lib/bot-thread";
import type { ChatMessage } from "../../lib/chat-types";
import { formatRelativeAge, relativeAgeTickMs } from "../../lib/relative-time";
import type { RunningTurn } from "../../lib/turn";

type Row = {
  id: string;
  title?: string;
  kind?: string | null;
  instructions?: string;
  parent_id?: string | null;
  archived?: boolean;
  updated_at?: string;
  preview?: string;
};

const STATUS_LABEL: Record<BotTaskStatus, string> = {
  running: "Running",
  "needs-you": "Needs you",
  done: "Done",
  failed: "Failed",
};

const STATUS_COLOR: Record<BotTaskStatus, string> = {
  running: "text-[#3b82f6]",
  "needs-you": "text-warn",
  done: "text-muted",
  failed: "text-err",
};

/** The right column for a selected bot. Files stay hidden. */
export function BotInfoPane({
  groups,
  botId,
  runningTurns,
  waitingIds,
  messages = [],
  onOpenTask,
  homeBot,
  machines = [],
}: {
  groups: readonly { name: string; path: string; conversations: readonly Row[] }[];
  botId: string;
  runningTurns: Record<string, RunningTurn>;
  waitingIds: ReadonlySet<string>;
  messages?: readonly ChatMessage[];
  onOpenTask?: (id: string) => void;
  homeBot?: DesktopBot;
  machines?: readonly BotMachine[];
}) {
  const group = groups.find((item) => item.conversations.some((row) => row.id === botId && row.kind === "bot"));
  const bot = group?.conversations.find((row) => row.id === botId);
  const recordTasks = homeBot?.tasks ?? [];
  const taskRows = recordTasks.length
    ? recordTasks.map((task) => ({
        id: task.id,
        title: task.title,
        updated_at: "",
        preview: "",
        status: task.status,
      }))
    : (group?.conversations ?? []).filter((row) => row.parent_id === botId && row.archived !== true);
  const tasks = botPaneTasks(
    taskRows,
    botThreadItems(Array.isArray(messages) ? messages : []),
    runningTurns,
    waitingIds,
  );
  const instructions = (homeBot?.instructions ?? bot?.instructions)?.trim() ?? "";
  const title = homeBot?.title?.trim() || bot?.title?.trim() || "Bot";
  const place = homeBot?.home_name?.trim() || group?.name || "This Mac";
  const running = tasks.filter((task) => task.status === "running" || task.status === "needs-you").length;
  const blocked = running > 0 || moveBlocked(recordTasks);
  const nowMs = useAgeClock(tasks.map((task) => task.updatedAt).join("\n"));
  return (
    <aside className="flex h-full w-[300px] shrink-0 flex-col border-l border-line/35 bg-sidebar">
      <div className="flex items-center gap-2.5 border-b border-line/35 px-3 py-3">
        <BotAvatar seed={botId} className="size-8" />
        <div className="min-w-0">
          <h2 className="m-0 truncate text-[14px] font-medium text-ink">{title}</h2>
          <p className="m-0 truncate text-[12px] text-muted">{place}</p>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
        <h3 className="m-0 text-[11px] font-medium text-muted">Instructions</h3>
        {instructions ? (
          <p className="mt-1.5 mb-0 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">{instructions}</p>
        ) : (
          <p className="mt-1.5 mb-0 text-[13px] text-muted">No instructions yet.</p>
        )}
        <div className="mt-5 mb-1.5 flex items-baseline justify-between gap-2">
          <h3 className="m-0 text-[11px] font-medium text-muted">Tasks</h3>
          <p className="m-0 text-[11px] text-muted">
            {tasks.length === 0 ? "None yet" : running ? `${running} running` : String(tasks.length)}
          </p>
        </div>
        {tasks.length === 0 ? (
          <p className="m-0 text-[13px] leading-relaxed text-ink">Ask this bot to work in the project. Each run shows up here.</p>
        ) : (
          <ul className="m-0 list-none p-0">
            {tasks.map((task) => (
              <li key={task.id}>
                <TaskButton task={task} nowMs={nowMs} onOpen={onOpenTask} />
              </li>
            ))}
          </ul>
        )}
        {homeBot ? (
          <HomeSelect bot={homeBot} machines={machines} disabled={blocked} reason={moveReason(tasks)} />
        ) : null}
      </div>
    </aside>
  );
}

function moveReason(tasks: readonly BotPaneTask[]): string {
  const live = tasks.filter((task) => task.status === "running" || task.status === "needs-you");
  if (live.length === 1) return `${live[0].title} is still running.`;
  if (live.length > 1) return `${live.length} tasks are still running.`;
  return "A task is still running.";
}

function HomeSelect({
  bot,
  machines,
  disabled,
  reason,
}: {
  bot: DesktopBot;
  machines: readonly BotMachine[];
  disabled: boolean;
  reason: string;
}) {
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState("");
  const options = machineChoices(machines, { id: bot.home, name: bot.home_name });
  if (options.length < 2) return null;
  return (
    <div className="mt-5">
      <h3 className="m-0 text-[11px] font-medium text-muted">Machine</h3>
      <div className="mt-1.5">
        <OptionSelect
          label="Machine"
          value={bot.home}
          disabled={disabled || moving || options.length < 2}
          options={options.map((row) => ({
            value: row.id,
            label: row.ready ? row.name : `${row.name} (offline)`,
            disabled: !row.ready,
          }))}
          onValueChange={(next) => {
            if (next === bot.home || moving) return;
            setMoving(true);
            setError("");
            void moveBot(bot.id, bot.home, next)
              .then((row) => {
                upsertBotHome(row);
              })
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : String(err));
              })
              .finally(() => setMoving(false));
          }}
        />
      </div>
      {disabled && !moving ? <p className="mt-1.5 mb-0 text-[12px] leading-relaxed text-muted">{reason}</p> : null}
      {error ? <p className="mt-1.5 mb-0 text-[12px] text-err">{error}</p> : null}
    </div>
  );
}

function TaskButton({
  task,
  nowMs,
  onOpen,
}: {
  task: BotPaneTask;
  nowMs: number;
  onOpen?: (id: string) => void;
}) {
  const age = formatRelativeAge(task.updatedAt, nowMs);
  return (
    <button
      type="button"
      onClick={() => onOpen?.(task.id)}
      title={task.preview || task.title}
      aria-label={task.status === "done" ? task.title : `${task.title}, ${STATUS_LABEL[task.status]}`}
      className={`flex w-full cursor-pointer items-start gap-2 rounded-[8px] px-2 py-1.5 text-left hover:bg-wash ${
        task.status === "running" || task.status === "needs-you" ? "bg-wash" : ""
      }`}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] leading-5 text-ink line-clamp-2">{task.title}</span>
        {age || task.preview ? (
          <span className="mt-0.5 block truncate text-[11px] text-muted">
            {age ? <span className="tabular-nums">{age}</span> : null}
            {age && task.preview ? <span className="px-1 text-muted/50">·</span> : null}
            {task.preview}
          </span>
        ) : null}
      </span>
      <TaskMark status={task.status} />
    </button>
  );
}

function TaskMark({ status }: { status: BotTaskStatus }) {
  if (status === "done") return null;
  return (
    <span className={`flex shrink-0 items-center gap-1.5 pt-0.5 text-[11px] ${STATUS_COLOR[status]}`}>
      {status === "running" ? <GridLoader label="Running" /> : null}
      {STATUS_LABEL[status]}
    </span>
  );
}

function useAgeClock(key: string): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    let timer = 0;
    const arm = () => {
      const now = Date.now();
      setNowMs((prev) => (Math.abs(now - prev) < 500 ? prev : now));
      const stamps = key ? key.split("\n") : [];
      let wait = 60_000;
      for (const stamp of stamps) wait = Math.min(wait, relativeAgeTickMs(stamp, now));
      timer = window.setTimeout(arm, wait);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [key]);
  return nowMs;
}
