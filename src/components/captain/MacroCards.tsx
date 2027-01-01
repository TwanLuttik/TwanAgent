import { useEffect, useState } from "react";
import { useMacroAction, useMacroSelect } from "../../hooks/useMacros";
import { missingParams, paramLabel, plural, sameProject, startValues, stepDetail, stepFull, stepNotes, type Macro, type MacroProposal, type MacroRun, type MacroStep, type MacroVars } from "../../lib/captain-macros";
import { cn } from "../../lib/cn";
import { acceptMacro, dismissMacro, refreshMacros, runMacro, scopeKey, type MacroScope } from "../../lib/macro-store";
import { folderName } from "../../lib/project-rows";
import { Symbol } from "../Symbol";
import { Button } from "../ui/button";
import { Segmented } from "../ui/nav";
import { OptionSelect } from "../ui/option-select";
import { focusRing } from "../ui/styles";
import { Switch } from "../ui/switch";
import { FeedError, Panel, Pill, Quiet, useFeed } from "./FeedBits";
import { EventLine } from "./FeedRows";
import { MACRO_FIELD, MACRO_ICON, MacroTag, MacroTile, PermissionTags, StepTag, Template } from "./MacroBits";
import { MacroEditor } from "./MacroEditor";
import { LOG, MacroRunCard } from "./MacroRunCard";

export { MacroRunCard };

// ---------- Proposal ----------

function ProposedStep({ step, index }: { step: MacroStep; index: number }) {
  const [open, setOpen] = useState(false);
  const notes = stepNotes(step);
  const ai = step.type === "ai";
  return (
    <li className={cn("rounded-[7px]", ai ? "macro-ai-row my-0.5" : "hover:bg-ink/[0.04]")}>
      <button type="button" aria-expanded={open} title="Show details" onClick={() => setOpen(!open)} className={cn("flex min-h-7 w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2 py-1 text-left text-[12.5px]", focusRing)}>
        <span className="w-3.5 shrink-0 text-right text-[11.5px] text-muted tabular-nums">{index + 1}</span>
        <span className={cn("w-[34%] max-w-40 shrink-0 truncate text-ink", ai && "font-medium")}>{step.title}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
          <span className={step.type === "shell" || step.type === "script" || step.type === "edit" ? "font-mono text-[11px]" : ""}>
            <Template text={stepDetail(step)} />
          </span>
          {notes.length ? ` · ${notes.join(" · ")}` : ""}
        </span>
        <StepTag type={step.type} />
      </button>
      {open ? (
        <div className="grid gap-1 px-2 pb-2 pl-8">
          <pre className={cn(LOG, "max-h-64")}>{stepFull(step)}</pre>
          <span className="text-[11.5px] text-muted">
            {[...notes, step.timeout ? `timeout ${step.timeout}s` : "", step.retries ? `${step.retry_delay}s between tries` : ""].filter(Boolean).join(" · ")}
          </span>
        </div>
      ) : null}
    </li>
  );
}

/** A macro a captain suggests. Nothing is saved until the user accepts. */
export function MacroProposalCard({ proposal, projectName, author }: { proposal: MacroProposal; projectName?: string; author?: string }) {
  const { draft } = proposal;
  const [ask, setAsk] = useState(draft.ask_first);
  const [editing, setEditing] = useState(false);
  const { busy, error, run } = useMacroAction();
  const change = Boolean(draft.id);
  const where = projectName || folderName(draft.project);
  const accept = change ? "Apply changes" : "Create";
  return (
    <Panel className="@container px-4 py-3.5">
      <div className="flex items-start gap-2.5">
        <MacroTile />
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-ink">
            {change ? <span className="font-normal text-muted">Change to </span> : null}
            {draft.name}
          </div>
          {draft.description ? (
            <div className="text-[12px] text-muted">
              When to use: <span className="text-ink/80">{draft.description}</span>
            </div>
          ) : null}
        </div>
        <MacroTag icon="folder">{where}</MacroTag>
        <span className="shrink-0 text-[12px] text-muted">{plural(draft.steps.length, "step")}</span>
      </div>
      {proposal.reason || author ? <p className="m-0 mt-2 text-[12.5px] text-ink/75">{[author ? `Proposed by ${author}.` : "", proposal.reason].filter(Boolean).join(" ")}</p> : null}
      <ol className="m-0 mt-2.5 -mx-1 list-none p-0">
        {draft.steps.map((step, i) => (
          <ProposedStep key={i} step={step} index={i} />
        ))}
      </ol>
      <div className={cn("mt-2.5 grid gap-2", draft.params.length > 0 && "@lg:grid-cols-2")}>
        <div className="rounded-[10px] bg-ink/[0.05] px-3 py-2">
          <div className="mb-1.5 text-[12px] text-muted">Permissions it needs</div>
          <PermissionTags names={proposal.permissions} />
        </div>
        {draft.params.length ? (
          <div className="min-w-0 rounded-[10px] bg-ink/[0.05] px-3 py-2">
            <div className="mb-1 text-[12px] text-muted">Parameters</div>
            {draft.params.map((p) => (
              <div key={p.name} className="truncate text-[12px] text-muted" title={p.description || undefined}>
                <code className="rounded-[4px] px-1 font-mono text-[11px] text-ink">{`{${p.name}}`}</code> {paramLabel(p)}
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <button type="button" role="switch" aria-checked={ask} onClick={() => setAsk(!ask)} className={cn("flex cursor-pointer items-center gap-2.5 rounded-[8px] font-medium text-ink", focusRing)}>
          <Switch on={ask} />
          Ask before each run
        </button>
        <span className="text-[12px] text-muted">{ask ? "Captains wait for your approval" : "Captains may run it when needed"}</span>
      </div>
      <FeedError text={error} className="mt-2" />
      <div className="mt-3 flex flex-wrap gap-1.5 border-t border-ink/[0.07] pt-3">
        <Pill solid icon="checkmark" disabled={busy} onClick={() => void run(() => acceptMacro(proposal, ask === draft.ask_first ? undefined : { ...draft, ask_first: ask }))}>
          {accept}
        </Pill>
        <Pill disabled={busy} onClick={() => setEditing(true)}>
          Edit
        </Pill>
        <Pill disabled={busy} onClick={() => void run(() => dismissMacro(proposal))}>
          Not now
        </Pill>
      </div>
      {editing ? <MacroEditor start={{ ...draft, ask_first: ask }} title="Proposed macro" saveLabel={accept} projectName={where} onSave={(m) => acceptMacro(proposal, m)} onClose={() => setEditing(false)} /> : null}
    </Panel>
  );
}

// ---------- Starting ----------

/** The values for one run. */
export function MacroRunForm({ macro, captain = "", onStarted, onCancel }: { macro: Macro; captain?: string; onStarted: (run: MacroRun) => void; onCancel: () => void }) {
  const [values, setValues] = useState<MacroVars>(() => startValues(macro.params));
  const { busy, error, run } = useMacroAction();
  const missing = missingParams(macro.params, values);
  const set = (name: string, value: string) => setValues({ ...values, [name]: value });
  const go = () => {
    if (busy || missing.length) return;
    void run(async () => onStarted(await runMacro(macro, values, captain)));
  };
  return (
    <div
      className="grid gap-3"
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          go();
        }
      }}
    >
      {macro.params.map((p, i) => (
        <div key={p.name} className="grid gap-1">
          <div className="flex items-baseline gap-2 text-[12px]">
            <span className="font-mono text-ink">{p.name}</span>
            {p.description ? <span className="min-w-0 truncate text-muted">{p.description}</span> : null}
          </div>
          {p.type === "bool" ? (
            <div className="flex">
              <Segmented look="flat" label={p.name} value={values[p.name] === "true" ? "true" : "false"} onChange={(v) => set(p.name, v)} options={[{ id: "true", label: "On" }, { id: "false", label: "Off" }]} />
            </div>
          ) : p.type === "choice" ? (
            <OptionSelect flat label={p.name} value={values[p.name] ?? ""} options={p.choices.map((c) => ({ value: c, label: c }))} onValueChange={(v) => set(p.name, v)} />
          ) : (
            <input aria-label={p.name} autoFocus={i === 0} className={MACRO_FIELD} value={values[p.name] ?? ""} placeholder={p.default ?? "Required"} onChange={(e) => set(p.name, e.target.value)} />
          )}
        </div>
      ))}
      {macro.params.length ? null : <p className="m-0 text-[12px] text-muted">Run {plural(macro.steps.length, "step")} now?</p>}
      <FeedError text={error} />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="toolbar" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={busy || missing.length > 0} onClick={go}>
          <Symbol name="play.fill" className="size-3" />
          Run
        </Button>
      </div>
    </div>
  );
}

// ---------- Feed ----------

const looked = new Set<string>();

/** A macro item in a captain's chat. */
export function MacroFeedCard({ what, id, name }: { what: "run" | "proposal"; id: string; name: string }) {
  const feed = useFeed();
  const scope: MacroScope = { captain: feed.chatId, home: feed.home };
  const run = useMacroSelect(scope, (b) => (what === "run" ? b.runs.find((r) => r.id === id) : undefined));
  const proposal = useMacroSelect(scope, (b) => (what === "proposal" ? b.proposals.find((p) => p.id === id) : undefined));
  const loaded = useMacroSelect(scope, (b) => b.loaded);
  const error = useMacroSelect(scope, (b) => b.error);
  const saved = useMacroSelect(scope, (b) => (proposal?.macro_id ? b.macros.some((m) => m.id === proposal.macro_id && sameProject(m.project, proposal.draft.project)) : false));
  const found = Boolean(run || proposal);
  const key = scopeKey(scope);
  useEffect(() => {
    // The call can reach the chat before the store hears of it.
    if (!loaded || found || looked.has(id)) return;
    looked.add(id);
    refreshMacros(key);
  }, [loaded, found, key, id]);

  if (run) {
    return (
      <div className="max-w-[40rem]">
        <MacroRunCard run={run} captain={feed.chatId} folded />
      </div>
    );
  }
  if (proposal?.status === "pending") {
    return (
      <div className="max-w-[40rem]">
        <MacroProposalCard proposal={proposal} />
      </div>
    );
  }
  if (proposal) {
    const made = proposal.status === "created";
    return (
      <EventLine icon={MACRO_ICON} label={made ? "Saved macro" : "Skipped macro"} subject={proposal.draft.name} gone={made && !saved} detail={proposal.draft.description}>
        {made && saved && feed.openMacros ? <Quiet onClick={feed.openMacros}>View</Quiet> : null}
      </EventLine>
    );
  }
  return (
    <div className="flex min-h-7 items-center gap-2 text-[12px] text-muted">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.06]">
        <Symbol name={MACRO_ICON} className="size-3" />
      </span>
      <span className="min-w-0 truncate">
        {what === "run" ? "Macro" : "Proposed macro"} <span className="text-ink/80">{name}</span>
        {loaded ? ` · ${error || "no longer kept"}` : ""}
      </span>
    </div>
  );
}
