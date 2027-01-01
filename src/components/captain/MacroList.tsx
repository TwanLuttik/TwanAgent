import { useRef, useState } from "react";
import { useCaptainSelect } from "../../hooks/useCaptainSelect";
import { useCaptainMacroScope, useMacroAction, useMacros, useMacroSelect } from "../../hooks/useMacros";
import { agoLabel, captainMacros, isLive, lastRun, macroSummary, needsAction, plural, RUN_WORD, sameProject, stepType, type Macro, type MacroProposal, type MacroRun } from "../../lib/captain-macros";
import { cn } from "../../lib/cn";
import { deleteMacro, dismissMacro, runMacro, saveMacro } from "../../lib/macro-store";
import { folderName } from "../../lib/project-rows";
import { PopMenu } from "../composer/PopMenu";
import { ListSkeleton } from "../Skeleton";
import { Symbol } from "../Symbol";
import { Button, IconButton } from "../ui/button";
import { controlTransition, focusRing } from "../ui/styles";
import { FeedError } from "./FeedBits";
import { MACRO_ICON, MacroGlyph, MacroTile } from "./MacroBits";
import { MacroEditor } from "./MacroEditor";
import { MacroProposalCard, MacroRunCard, MacroRunForm } from "./MacroCards";

/** Who can send a builder for a run. */
export function useBuilderFor(run: MacroRun): string {
  return useCaptainSelect((view) => {
    const here = view.captains.filter((c) => sameProject(c.home, run.project));
    return (here.find((c) => c.id === run.captain_id) ?? here.find((c) => c.id === run.spec?.created_by) ?? here.find((c) => !c.child))?.id ?? "";
  });
}

export function MacroRunHere({ run, captain }: { run: MacroRun; captain?: string }) {
  const fallback = useBuilderFor(run);
  return (
    <div className="macro-surface">
      <MacroRunCard run={run} captain={captain || fallback} />
    </div>
  );
}

/** One saved macro with its last run and actions. */
export function MacroRow({ macro, runs, captain = "", projectName, boxed = false }: { macro: Macro; runs: readonly MacroRun[]; captain?: string; projectName: string; boxed?: boolean }) {
  const [mode, setMode] = useState<"" | "run" | "edit" | "delete" | "show">("");
  const [started, setStarted] = useState("");
  const { busy, error, run } = useMacroAction();
  const last = lastRun(runs, macro.id);
  const taken = runs.some((r) => isLive(r) && sameProject(r.project, macro.project));
  const live = Boolean(last && isLive(last));
  const shown = last && (live || mode === "show" || started === last.id || (started && last.resumed_from === started) || (needsAction(last) && last.started_by === "user"));
  const ai = macro.steps.some((s) => s.type === "ai");
  const icon = macro.steps.length === 1 ? stepType(macro.steps[0].type).icon : ai ? "sparkles" : MACRO_ICON;
  const start = () => {
    if (macro.params.length || macro.ask_first) return setMode("run");
    void run(async () => setStarted((await runMacro(macro, {}, captain)).id));
  };
  const outcome = last ? (
    <button type="button" aria-expanded={Boolean(shown)} title="Show the last run" onClick={() => { setStarted(""); setMode(mode === "show" ? "" : "show"); }} className={cn("flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] px-1 text-[12px] text-muted tabular-nums hover:text-ink", focusRing)}>
      <MacroGlyph status={last.status} className="size-3" />
      {RUN_WORD[last.status] ?? last.status}
      {live ? "" : ` · ${agoLabel(last.ended_at || last.started_at)}`}
    </button>
  ) : (
    <span className="shrink-0 px-1 text-[12px] text-muted/70">Never run</span>
  );
  return (
    <div className={cn("grid grid-cols-1 gap-2.5", boxed ? "rounded-[12px] bg-ink/[0.04] px-3.5 py-3" : "rounded-[9px] px-3.5 py-2 hover:bg-ink/[0.03]")}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <MacroTile icon={icon} tone={ai ? "ai" : "plain"} />
        <button type="button" onClick={() => setMode("edit")} className={cn("min-w-32 flex-1 cursor-pointer rounded-[6px] text-left", focusRing)}>
          <span className="flex items-center gap-2 text-[13px] leading-[18px] font-medium text-ink">
            <span className="truncate">{macro.name}</span>
            {macro.ask_first ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-normal text-muted">
                <Symbol name="lock" className="size-3" />
                Asks first
              </span>
            ) : null}
          </span>
          <span className="block truncate text-[12px] leading-[18px] text-muted" title={macro.description || undefined}>
            {macroSummary(macro)}
          </span>
        </button>
        <div className="ml-auto flex items-center gap-1">
          {mode === "delete" ? (
            <>
              <span className="mr-1 text-[12px] text-muted">Delete this macro?</span>
              <Button size="sm" variant="toolbar" onClick={() => setMode("")}>
                Cancel
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(() => deleteMacro(macro))}>
                Delete
              </Button>
            </>
          ) : (
            <>
              {outcome}
              <IconButton tone="flat" label={`Edit ${macro.name}`} title="Edit" onClick={() => setMode("edit")}>
                <Symbol name="pencil" className="size-3.5" />
              </IconButton>
              <IconButton tone="flat" label={`Delete ${macro.name}`} title="Delete" className="hover:text-err!" onClick={() => setMode("delete")}>
                <Symbol name="trash" className="size-3.5" />
              </IconButton>
              <Button size="sm" className="ml-1" disabled={busy || taken} title={taken ? "A macro is already running in this project" : undefined} onClick={start}>
                <Symbol name="play.fill" className="size-3" />
                Run
              </Button>
            </>
          )}
        </div>
      </div>
      <FeedError text={error} />
      {mode === "run" ? (
        <div className="rounded-[10px] bg-ink/[0.04] p-3">
          <MacroRunForm
            macro={macro}
            captain={captain}
            onCancel={() => setMode("")}
            onStarted={(r) => {
              setStarted(r.id);
              setMode("");
            }}
          />
        </div>
      ) : null}
      {shown && last ? <MacroRunHere key={last.id} run={last} captain={captain} /> : null}
      {mode === "edit" ? <MacroEditor start={macro} title="Edit macro" projectName={projectName} onSave={(m) => saveMacro(m, captain)} onClose={() => setMode("")} /> : null}
    </div>
  );
}

/** A pending proposal in a list. */
export function MacroProposalRow({ proposal, author, projectName }: { proposal: MacroProposal; author?: string; projectName: string }) {
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useMacroAction();
  const { draft } = proposal;
  if (open) {
    return (
      <div className="macro-surface grid gap-1">
        <MacroProposalCard proposal={proposal} projectName={projectName} author={author} />
        <Button size="sm" variant="toolbar" className="justify-self-end text-muted!" onClick={() => setOpen(false)}>
          Hide
        </Button>
      </div>
    );
  }
  return (
    <div className="grid gap-2 rounded-[12px] bg-accent/[0.09] px-3 py-2.5 ring-1 ring-accent/30 ring-inset">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] leading-[18px] font-medium text-ink">{draft.id ? `Change to ${draft.name}` : draft.name}</div>
          <div className="truncate text-[12px] leading-[18px] text-muted">
            {[author ? `${author} in ${projectName}` : "", plural(draft.steps.length, "step"), proposal.reason || draft.description].filter(Boolean).join(" · ")}
          </div>
        </div>
        <Button size="sm" variant="toolbar" disabled={busy} onClick={() => void run(() => dismissMacro(proposal))}>
          Not now
        </Button>
        <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
          Review
        </Button>
      </div>
      <FeedError text={error} />
    </div>
  );
}

/** Macros one captain created, and what it proposes. */
export function MacrosPanel({ id, home }: { id: string; home: string }) {
  const scope = useCaptainMacroScope(id, home);
  const board = useMacros(scope);
  if (!scope) return <p className="m-0 text-[12px] text-muted">Update the server to use macros.</p>;
  if (!board.loaded) return <ListSkeleton label="Loading macros" className="py-1" />;
  const { macros, proposals } = captainMacros(board, id);
  const others = board.macros.length - macros.length;
  const where = folderName(home);
  return (
    <div className="@container grid grid-cols-1 gap-4">
      <p className="m-0 text-[12px] leading-relaxed text-muted">
        Fixed sequences of steps this captain proposed. They run directly, without an agent.
        {others > 0 ? ` It can also run ${plural(others, "other macro")} in this project, listed in Settings.` : ""}
      </p>
      <FeedError text={board.error} />
      {proposals.length ? (
        <section className="grid gap-2">
          <h3 className="m-0 text-[13px] font-medium text-ink">Proposals</h3>
          {proposals.map((p) => (
            <MacroProposalRow key={p.id} proposal={p} projectName={where} />
          ))}
        </section>
      ) : null}
      {macros.length ? (
        <section className="grid grid-cols-1 gap-2">
          {proposals.length ? <h3 className="m-0 text-[13px] font-medium text-ink">Created</h3> : null}
          {macros.map((m) => (
            <MacroRow key={m.id} boxed macro={m} runs={board.runs} captain={id} projectName={where} />
          ))}
        </section>
      ) : proposals.length ? null : (
        <div className="flex flex-col items-center gap-1 rounded-[12px] bg-ink/[0.03] px-6 py-9 text-center">
          <Symbol name={MACRO_ICON} className="mb-2 size-5 text-muted" />
          <p className="m-0 text-[13px] font-medium text-ink">No macros yet</p>
          <p className="m-0 max-w-72 text-[12px] leading-relaxed text-muted">Ask this captain to turn repeated work into a macro. You can also make one in Settings.</p>
        </div>
      )}
    </div>
  );
}

export function useCaptainMacroCount(id: string, home: string): number {
  const scope = useCaptainMacroScope(id, home);
  return useMacroSelect(scope, (b) => {
    const mine = captainMacros(b, id);
    return mine.macros.length + mine.proposals.length;
  });
}

/** Runs a macro of this project from beside the captain's name. */
export function MacroLauncher({ id, home }: { id: string; home: string }) {
  const scope = useCaptainMacroScope(id, home);
  const macros = useMacroSelect(scope, (b) => b.macros);
  const taken = useMacroSelect(scope, (b) => b.runs.some(isLive));
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Macro | null>(null);
  if (!macros.length) return null;
  const close = () => {
    setOpen(false);
    setPicked(null);
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label="Run a macro"
        aria-expanded={open}
        title="Run a macro"
        onClick={() => (open ? close() : setOpen(true))}
        className={cn("channel-header pointer-events-auto flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-ink/75 transition-colors hover:text-ink", focusRing)}
      >
        <Symbol name={MACRO_ICON} className={cn("size-3.5", taken && "text-accent")} />
      </button>
      <PopMenu open={open} anchor={button} label="Run a macro" width={300} placement="below" onClose={close}>
        {picked ? (
          <div className="grid gap-3 p-2">
            <div className="truncate text-[13px] font-medium text-ink">{picked.name}</div>
            {picked.params.length ? null : <ol className="m-0 grid gap-0.5 pl-5 text-[12px] text-muted">{picked.steps.map((s, i) => <li key={i}>{s.title}</li>)}</ol>}
            <MacroRunForm macro={picked} captain={id} onStarted={close} onCancel={() => setPicked(null)} />
          </div>
        ) : (
          <div className="grid max-h-80 overflow-y-auto">
            <div className="px-2 py-1 text-[11.5px] text-muted">{taken ? "A macro is already running" : "Run a macro"}</div>
            {macros.map((m) => (
              <button key={m.id} type="button" disabled={taken} onClick={() => setPicked(m)} className={cn("grid cursor-pointer rounded-[7px] px-2 py-1.5 text-left hover:bg-wash disabled:cursor-default disabled:opacity-50", controlTransition, focusRing)}>
                <span className="truncate text-[13px] text-ink">{m.name}</span>
                <span className="truncate text-[11.5px] text-muted">{macroSummary(m)}</span>
              </button>
            ))}
          </div>
        )}
      </PopMenu>
    </>
  );
}
