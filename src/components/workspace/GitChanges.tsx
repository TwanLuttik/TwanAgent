import { memo, useMemo, useRef } from "react";
import { cn } from "../../lib/cn";
import { sameData } from "../../lib/keep-same";
import { gitLineStats, type GitChangeTreeNode } from "../../lib/core";
import { gitTreeChanges, hasUnstagedWork, stageState } from "../../lib/git-pane";
import type { GitChange } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { GitIconButton, GitLineStats, GitPathLabel, GitStatus, StageCheck } from "./gitBits";

export type ChangeActions = {
  busy: boolean;
  onOpen: (row: GitChange, mode?: "preview" | "pin") => void;
  onStage: (paths: string[]) => void;
  onUnstage: (paths: string[]) => void;
  onDiscard: (paths: string[]) => void;
};

const ROW = cn("flex h-7 w-full items-center rounded-[6px] px-1 text-left", controlTransition);

export function ChangeTree({
  node,
  depth,
  selected,
  collapsed,
  onToggle,
  actions,
}: {
  node: GitChangeTreeNode<GitChange>;
  depth: number;
  selected: string | null;
  collapsed: Record<string, boolean>;
  onToggle: (path: string) => void;
  actions: ChangeActions;
}) {
  const indent = 6 + depth * 12;
  if (node.kind === "file") {
    return (
      <ChangeFileRow row={node.change} selected={selected === node.change.path} indent={indent + 20} tree actions={actions} />
    );
  }

  const open = !collapsed[node.path];
  const inside = gitTreeChanges(node);
  const state = stageState(inside);
  return (
    <div>
      <div className={cn(ROW, "hover:bg-wash")}>
        <StageCheck
          state={state}
          label={`Stage ${node.path}`}
          title={state === "all" ? "Unstage folder" : "Stage folder"}
          disabled={actions.busy}
          onToggle={() => {
            if (state === "all") actions.onUnstage(inside.map((row) => row.path));
            else actions.onStage(inside.filter(hasUnstagedWork).map((row) => row.path));
          }}
        />
        <button
          type="button"
          aria-expanded={open}
          title={node.path}
          onClick={() => onToggle(node.path)}
          className={cn("flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-[6px] pr-1 text-left text-muted hover:text-ink", focusRing)}
          style={{ paddingLeft: indent }}
        >
          <Symbol name="chevron.right" className={cn("mx-px size-3 transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate pl-0.5 text-[13px]">{node.name}</span>
          {open ? null : <span className="text-[11px] tabular-nums">{inside.length}</span>}
        </button>
      </div>
      {open
        ? node.children.map((child) => (
            <ChangeTree
              key={child.kind === "dir" ? child.path : child.change.path}
              node={child}
              depth={depth + 1}
              selected={selected}
              collapsed={collapsed}
              onToggle={onToggle}
              actions={actions}
            />
          ))
        : null}
    </div>
  );
}

type RowProps = {
  row: GitChange;
  selected: boolean;
  indent?: number;
  tree?: boolean;
  actions: ChangeActions;
};

/** Handlers that forward to whatever was passed last, so rows keep one object. */
export function useSteadyActions(actions: ChangeActions): ChangeActions {
  const latest = useRef(actions);
  latest.current = actions;
  const { busy } = actions;
  return useMemo(
    () => ({
      busy,
      onOpen: (row, mode) => latest.current.onOpen(row, mode),
      onStage: (paths) => latest.current.onStage(paths),
      onUnstage: (paths) => latest.current.onUnstage(paths),
      onDiscard: (paths) => latest.current.onDiscard(paths),
    }),
    [busy],
  );
}

function sameRow(a: RowProps, b: RowProps): boolean {
  return (
    a.selected === b.selected &&
    a.indent === b.indent &&
    a.tree === b.tree &&
    a.actions === b.actions &&
    sameData(a.row, b.row)
  );
}

/** A refresh usually touches one file. The other rows stay as they are. */
export const ChangeFileRow = memo(function ChangeFileRow({ row, selected, indent = 6, tree = false, actions }: RowProps) {
  const state = stageState([row]);
  return (
    <div className={cn(ROW, "group/change", selected ? "bg-wash-strong" : "hover:bg-wash")}>
      <StageCheck
        state={state}
        label={`Stage ${row.path}`}
        title={state === "all" ? "Unstage" : state === "some" ? "Stage the rest of this file" : "Stage"}
        disabled={actions.busy}
        onToggle={() => (state === "all" ? actions.onUnstage([row.path]) : actions.onStage([row.path]))}
      />
      <button
        type="button"
        aria-current={selected || undefined}
        title={row.original && row.original !== row.path ? `${row.original} → ${row.path}` : row.path}
        onClick={() => actions.onOpen(row, "preview")}
        onDoubleClick={() => actions.onOpen(row, "pin")}
        className={cn("flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] pr-1.5 text-left", focusRing)}
        style={{ paddingLeft: indent }}
      >
        <GitPathLabel path={row.path} folder={!tree} deleted={row.status === "deleted"} />
        {/* On hover or keyboard focus the counts make way for Discard. */}
        <span className="flex group-hover/change:hidden group-has-[:focus-visible]/change:hidden @max-[15rem]:hidden">
          <GitLineStats {...gitLineStats(row)} compact />
        </span>
      </button>
      <GitIconButton
        small
        danger
        label={`Discard changes in ${row.path}`}
        title="Discard changes"
        icon="git.discard"
        disabled={actions.busy}
        className="hidden! group-hover/change:flex! group-has-[:focus-visible]/change:flex!"
        onClick={() => {
          if (window.confirm(`Discard changes in ${row.path}?`)) actions.onDiscard([row.path]);
        }}
      />
      <span className="flex pr-1 pl-0.5">
        <GitStatus status={row.status} />
      </span>
    </div>
  );
}, sameRow);
