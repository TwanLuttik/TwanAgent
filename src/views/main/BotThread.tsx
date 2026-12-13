import { ChatMarkdown } from "../../components/ChatMarkdown";
import { GridLoader } from "../../components/GridLoader";
import { Symbol } from "../../components/Symbol";
import { botThreadItems, type BotTaskStatus } from "../../lib/bot-thread";
import type { ChatMessage } from "../../lib/chat-types";

const MARK: Record<BotTaskStatus, string> = {
  running: "Running",
  "needs-you": "Needs you",
  done: "Done",
  failed: "Failed",
};

const STATUS_COLOR: Record<BotTaskStatus, string> = {
  running: "text-accent",
  "needs-you": "text-warn",
  done: "text-muted",
  failed: "text-err",
};

type ShellWait = { chatId: string; command: string };

/** The bot thread: your messages, the bot's replies, and one row per task. */
export function BotThread({
  messages,
  streamText = "",
  onOpenTask,
  shells = [],
  onShell,
}: {
  messages: readonly ChatMessage[];
  streamText?: string;
  onOpenTask?: (id: string) => void;
  shells?: readonly ShellWait[];
  onShell?: (chatId: string, allow: boolean) => void;
}) {
  const items = botThreadItems(messages);
  const live = streamText.trim();
  if (!items.length && !live) {
    return <p className="m-0 text-center text-[13px] text-muted">Tell this bot what you want.</p>;
  }
  return (
    <div className="mx-auto flex w-full max-w-[680px] flex-col gap-6 px-6 py-6">
      {items.map((item, index) =>
        item.kind === "text" ? (
          <div
            key={`${item.role}-${index}`}
            className={
              item.role === "user"
                ? "max-w-[78%] self-end rounded-[14px] bg-wash-strong px-3.5 py-2"
                : "max-w-full self-start"
            }
          >
            <ChatMarkdown text={item.text} className={item.role === "user" ? "bot-you" : "bot-copy"} />
          </div>
        ) : (
          <TaskRow
            key={item.id}
            title={item.title}
            status={item.status}
            conversationId={item.conversationId}
            shell={shells.find((row) => item.conversationId && row.chatId === item.conversationId)}
            onOpen={onOpenTask}
            onShell={onShell}
          />
        ),
      )}
      {live ? (
        <div className="max-w-full self-start">
          <ChatMarkdown text={live} live className="bot-copy" />
        </div>
      ) : null}
    </div>
  );
}

function TaskRow({
  title,
  status,
  conversationId,
  shell,
  onOpen,
  onShell,
}: {
  title: string;
  status: BotTaskStatus;
  conversationId?: string;
  shell?: ShellWait;
  onOpen?: (id: string) => void;
  onShell?: (chatId: string, allow: boolean) => void;
}) {
  const shown = shell ? "needs-you" : status;
  const open = conversationId && onOpen ? () => onOpen(conversationId) : undefined;
  return (
    <div className="rounded-[12px] border border-line/50 bg-panel px-3 py-2.5">
      <button
        type="button"
        onClick={open}
        disabled={!open}
        className={`flex w-full items-center gap-2.5 text-left ${open ? "cursor-pointer" : "cursor-default"}`}
      >
        {shown === "running" ? <GridLoader size={14} label="Running" /> : null}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{title}</span>
        <span className={`shrink-0 text-[12px] ${STATUS_COLOR[shown]}`}>{MARK[shown]}</span>
        {open ? <Symbol name="chevron.right" className="size-3 shrink-0 text-muted" /> : null}
      </button>
      {shell && conversationId ? (
        <div className="mt-2">
          <pre className="m-0 overflow-auto font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-all text-muted">
            {shell.command}
          </pre>
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              className="rounded-md bg-accent px-2.5 py-1 text-[12px] font-medium text-on-accent hover:bg-accent-hover"
              onClick={() => onShell?.(conversationId, true)}
            >
              Allow
            </button>
            <button
              type="button"
              className="rounded-md px-2.5 py-1 text-[12px] text-muted hover:bg-wash-strong hover:text-ink"
              onClick={() => onShell?.(conversationId, false)}
            >
              Deny
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
