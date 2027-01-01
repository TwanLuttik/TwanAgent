import { formatModelName } from "../lib/usage";
import { providerProfile } from "../lib/provider";
import { lineDiffRows, type LineDiffPart, type LineDiffRow } from "../lib/line-diff";
import type { ToolFileChange } from "../lib/core";
import { ChatLogo } from "./ConversationList";
import { RunningElapsed } from "./RunningElapsed";
import { Symbol } from "./Symbol";

export function SubagentConversationCard({
  title,
  model,
  modelName,
  openId,
  running,
  activity,
  startedAt,
  onOpen,
}: {
  title: string;
  model: string;
  modelName: string;
  openId: string;
  running: boolean;
  activity: string;
  startedAt: number;
  onOpen?: (id: string) => void;
}) {
  const caption = modelName.trim() || (model.trim() ? formatModelName(model) : "Subagent");
  const tool = activity.trim();
  const open = Boolean(openId && onOpen);
  return (
    <div className="group/chat my-0.5 flex items-center overflow-visible rounded-xl select-none hover:bg-wash">
      <button
        type="button"
        disabled={!open}
        onClick={() => {
          if (openId && onOpen) onOpen(openId);
        }}
        className={`flex min-w-0 flex-1 items-start gap-2 py-1.5 pr-2 pl-2 text-left text-ink ${
          open ? "cursor-pointer" : "cursor-default"
        }`}
      >
        <ChatLogo model={model} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[13px] leading-4 font-medium">{title}</span>
            {running && startedAt ? (
              <RunningElapsed
                startedAt={startedAt}
                className="shrink-0 text-[11px] leading-none tabular-nums text-muted"
              />
            ) : null}
          </span>
          {running && tool ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted">
              <Symbol name="arrow.turn.down.right" className="size-2.5 shrink-0 opacity-70" />
              <span className="min-w-0 truncate" title={tool}>
                {tool}
              </span>
            </span>
          ) : null}
          <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted">
            <ModelLineMark model={model} />
            <span className="min-w-0 truncate" title={caption}>
              {caption}
            </span>
          </span>
        </span>
        {running ? (
          <span
            className="mt-0.5 size-3.5 shrink-0 self-center animate-spin rounded-full border border-muted/55 border-t-transparent"
            aria-label="Running"
          />
        ) : null}
      </button>
    </div>
  );
}

/** Provider mark for the model line. The activity above keeps the turn arrow. */
function ModelLineMark({ model }: { model: string }) {
  if (!model.trim()) return <Symbol name="sparkles" className="size-2.5 shrink-0 opacity-70" />;
  const profile = providerProfile(model);
  const tone =
    profile.id === "anthropic" ? "text-[#d97757]" : profile.id === "minimax" ? "group/minimax" : "usage-mark-xai";
  return (
    <span className={`flex size-3 shrink-0 items-center justify-center ${tone}`} data-colored="">
      <Symbol name={profile.symbol} colored={profile.id === "minimax"} className="size-3" />
    </span>
  );
}

/** Combined additions and deletions, shown once on the edit that owns the file. */
export function LineChangeCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="flex shrink-0 items-baseline gap-1 font-mono text-[11px] leading-none tabular-nums">
      {additions > 0 ? <span className="text-ok">+{additions}</span> : null}
      {deletions > 0 ? <span className="text-err">-{deletions}</span> : null}
    </span>
  );
}

export function ToolDetail({ text }: { text: string }) {
  const lines = text.replace(/^\n+|\n+$/g, "").split("\n");
  const long = lines.length > 12;
  return (
    <div
      className={`font-mono text-[11px] leading-[1.35] text-muted ${long ? "max-h-52 overflow-y-auto pr-1" : ""}`}
    >
      {lines.map((line, i) => (
        <div key={i} className="whitespace-pre-wrap break-all [overflow-wrap:anywhere]">
          {line || " "}
        </div>
      ))}
    </div>
  );
}

export function InlineEditDiff({ change }: { change: ToolFileChange }) {
  const rows = lineDiffRows(change.removed, change.added);
  return (
    <pre className="overflow-x-hidden font-mono text-[11px] leading-[1.45]">
      {rows.map((row, i) => (
        <InlineDiffRow key={i} row={row} />
      ))}
    </pre>
  );
}

function InlineDiffRow({ row }: { row: LineDiffRow }) {
  if (row.kind === "same") {
    return (
      <div className="px-1.5 whitespace-pre-wrap break-all text-muted/80">{row.text || " "}</div>
    );
  }
  if (row.kind === "change") {
    return (
      <>
        <DiffToneLine tone="del" parts={row.removed} />
        <DiffToneLine tone="add" parts={row.added} />
      </>
    );
  }
  return <DiffToneLine tone={row.kind === "del" ? "del" : "add"} text={row.text} />;
}

function DiffToneLine({
  tone,
  text,
  parts,
}: {
  tone: "add" | "del";
  text?: string;
  parts?: LineDiffPart[];
}) {
  const removed = tone === "del";
  return (
    <div className={`px-1.5 whitespace-pre-wrap break-all ${removed ? "bg-err/10 text-err" : "bg-ok/10 text-ok"}`}>
      {parts ? (
        parts.map((part, i) =>
          part.changed ? (
            <span key={i} className={removed ? "bg-err/20" : "bg-ok/25"}>
              {part.text}
            </span>
          ) : (
            <span key={i}>{part.text}</span>
          ),
        )
      ) : (
        text || " "
      )}
    </div>
  );
}
