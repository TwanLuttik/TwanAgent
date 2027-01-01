import { useEffect, useState, type ReactNode } from "react";
import { useMacroAction } from "../../hooks/useMacros";
import {
  blankEdit,
  blankParam,
  blankStep,
  canRepeat,
  cleanDraft,
  defaultTimeout,
  draftProblem,
  moveItem,
  retypeStep,
  sameProject,
  SKIP_OPTIONS,
  skipNeedsVar,
  splitArgs,
  splitChoices,
  STEP_TYPES,
  stepDetail,
  stepType,
  varsBefore,
  type Macro,
  type MacroEdit,
  type MacroParam,
  type MacroParamType,
  type MacroStep,
  type MacroStepType,
} from "../../lib/captain-macros";
import { cn } from "../../lib/cn";
import { listProjectGroups, type ProjectGroup, type ProjectGroupMember } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { Button, IconButton } from "../ui/button";
import { Dialog, DialogTitle } from "../ui/dialog";
import { Segmented } from "../ui/nav";
import { OptionSelect, type OptionItem } from "../ui/option-select";
import { controlTransition, focusRing } from "../ui/styles";
import { Switch } from "../ui/switch";
import { FeedError } from "./FeedBits";
import { AI_TEXT, MACRO_AREA, MACRO_FIELD, MacroTile } from "./MacroBits";

const MONO = "font-mono text-[12px]!";
const PARAM_TYPES: OptionItem[] = [
  { value: "string", label: "Text" },
  { value: "bool", label: "On/off" },
  { value: "choice", label: "Choice" },
];
const INTERPRETERS: OptionItem[] = [
  { value: "", label: "Automatic" },
  { value: "sh", label: "sh" },
  { value: "bash", label: "bash" },
  { value: "python", label: "Python" },
  { value: "node", label: "Node" },
  { value: "powershell", label: "PowerShell" },
];

function Field({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("grid min-w-0 content-start gap-1.5", className)}>
      <div className="text-[12px] leading-4 text-muted">{label}</div>
      {children}
      {hint ? <div className="text-[11.5px] leading-snug text-muted/80">{hint}</div> : null}
    </div>
  );
}

function Text({ label, value, onChange, placeholder, mono, autoFocus, max }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; autoFocus?: boolean; max?: number }) {
  return <input aria-label={label} autoFocus={autoFocus} spellCheck={!mono} maxLength={max} className={cn(MACRO_FIELD, mono && MONO)} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

function Area({ label, value, onChange, placeholder, mono, rows = 3 }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; rows?: number }) {
  return <textarea aria-label={label} rows={rows} spellCheck={!mono} className={cn(MACRO_AREA, mono && MONO)} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />;
}

function Count({ label, value, onChange, placeholder, max }: { label: string; value: number; onChange: (v: number) => void; placeholder?: string; max: number }) {
  return (
    <input
      aria-label={label}
      type="number"
      min={0}
      max={max}
      className={cn(MACRO_FIELD, "tabular-nums")}
      value={value || ""}
      placeholder={placeholder}
      onChange={(e) => onChange(Math.max(0, Math.min(max, Math.round(Number(e.target.value) || 0))))}
    />
  );
}

function Flip({ on, onChange, label, hint }: { on: boolean; onChange: (on: boolean) => void; label: string; hint?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className={cn("flex w-full cursor-pointer items-center justify-between gap-4 rounded-[8px] text-left", focusRing)}>
      <span className="min-w-0">
        <span className="block text-[12.5px] text-ink">{label}</span>
        {hint ? <span className="block text-[11.5px] leading-snug text-muted">{hint}</span> : null}
      </span>
      <Switch on={on} />
    </button>
  );
}

function Icon({ icon, label, onClick, disabled, danger }: { icon: string; label: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <IconButton tone="flat" label={label} disabled={disabled} onClick={onClick} className={danger ? "hover:text-err!" : ""}>
      <Symbol name={icon} className="size-3.5" />
    </IconButton>
  );
}

/** A list typed as text, so separators survive while typing. */
function ListInput({ label, value, onChange, split, join, multiline, placeholder }: { label: string; value: string[]; onChange: (v: string[]) => void; split: (t: string) => string[]; join: string; multiline?: boolean; placeholder?: string }) {
  const [text, setText] = useState(() => value.join(join));
  const change = (next: string) => {
    setText(next);
    onChange(split(next));
  };
  return multiline ? <Area label={label} mono rows={2} value={text} placeholder={placeholder} onChange={change} /> : <Text label={label} value={text} placeholder={placeholder} onChange={change} />;
}

function ParamRow({ param, onChange, onRemove }: { param: MacroParam; onChange: (p: MacroParam) => void; onRemove: () => void }) {
  const set = (patch: Partial<MacroParam>) => onChange({ ...param, ...patch });
  return (
    <div className="grid gap-2 rounded-[10px] bg-ink/[0.03] p-2.5">
      <div className="grid grid-cols-[minmax(0,1fr)_7rem_minmax(0,1fr)_auto] items-center gap-2">
        <Text label="Parameter name" mono value={param.name} placeholder="name" onChange={(name) => set({ name })} />
        <OptionSelect flat label="Parameter type" value={param.type} options={PARAM_TYPES} onValueChange={(type) => set({ type: type as MacroParamType, default: type === "bool" ? "false" : null })} />
        {param.type === "bool" ? (
          <OptionSelect flat label="Default" value={param.default === "true" ? "true" : "false"} options={[{ value: "false", label: "Off by default" }, { value: "true", label: "On by default" }]} onValueChange={(v) => set({ default: v })} />
        ) : param.type === "choice" ? (
          <OptionSelect flat label="Default" placeholder="Default" value={param.default && param.choices.includes(param.default) ? param.default : (param.choices[0] ?? "")} options={[...new Set(param.choices)].map((c) => ({ value: c, label: c }))} onValueChange={(v) => set({ default: v })} />
        ) : (
          <Text label="Default" value={param.default ?? ""} placeholder="Default (empty = required)" onChange={(v) => set({ default: v || null })} />
        )}
        <Icon icon="trash" label="Remove parameter" danger onClick={onRemove} />
      </div>
      <div className={cn("grid gap-2", param.type === "choice" && "grid-cols-2")}>
        {param.type === "choice" ? <ListInput label="Choices" value={param.choices} split={splitChoices} join=", " placeholder="Choices, separated by commas" onChange={(choices) => set({ choices })} /> : null}
        <Text label="Parameter description" value={param.description} max={300} placeholder="What it is (optional)" onChange={(description) => set({ description })} />
      </div>
    </div>
  );
}

function ScriptFields({ step, set }: { step: MacroStep; set: (patch: Partial<MacroStep>) => void }) {
  const [source, setSource] = useState<"body" | "path">(step.path ? "path" : "body");
  const [kept, setKept] = useState({ script: step.script, path: step.path });
  const pick = (next: "body" | "path") => {
    if (next === source) return;
    const both = source === "body" ? { ...kept, script: step.script } : { ...kept, path: step.path };
    setKept(both);
    setSource(next);
    set(next === "body" ? { script: both.script, path: "" } : { path: both.path, script: "" });
  };
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Source">
          <Segmented look="flat" label="Script source" value={source} onChange={pick} options={[{ id: "body", label: "Stored script" }, { id: "path", label: "Project file" }]} />
        </Field>
        <Field label="Interpreter" className="w-40">
          <OptionSelect flat label="Interpreter" value={step.interpreter} options={INTERPRETERS} onValueChange={(interpreter) => set({ interpreter })} />
        </Field>
      </div>
      {source === "body" ? (
        <Field label="Script" hint="Only sh and bash accept {variables}. Others read MACRO_NAME from the environment.">
          <Area label="Script" mono rows={8} value={step.script} placeholder="echo hello" onChange={(script) => set({ script })} />
        </Field>
      ) : (
        <Field label="Path in the project">
          <Text label="Script path" mono value={step.path} placeholder="scripts/build.sh" onChange={(path) => set({ path })} />
        </Field>
      )}
      <Field label="Arguments" hint="One per line.">
        <ListInput multiline label="Arguments" value={step.args} split={splitArgs} join={"\n"} placeholder="--release" onChange={(args) => set({ args })} />
      </Field>
    </>
  );
}

function EditFields({ edits, onChange }: { edits: MacroEdit[]; onChange: (edits: MacroEdit[]) => void }) {
  const set = (i: number, patch: Partial<MacroEdit>) => onChange(edits.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  return (
    <Field label="Edits">
      {edits.map((edit, i) => (
        <div key={i} className="grid gap-2 rounded-[10px] bg-ink/[0.03] p-2.5">
          <div className="flex items-center gap-2">
            <Text label="File" mono value={edit.path} placeholder="package.json" onChange={(path) => set(i, { path })} />
            <Icon icon="doc.on.doc" label="Duplicate edit" onClick={() => onChange([...edits.slice(0, i + 1), { ...edit }, ...edits.slice(i + 1)])} />
            <Icon icon="trash" label="Remove edit" danger disabled={edits.length < 2} onClick={() => onChange(edits.filter((_, j) => j !== i))} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Area label="Find" mono rows={2} value={edit.find} placeholder="Find" onChange={(find) => set(i, { find })} />
            <Area label="Replace with" mono rows={2} value={edit.replace} placeholder="Replace with" onChange={(replace) => set(i, { replace })} />
          </div>
          <Flip on={edit.replace_all} onChange={(replace_all) => set(i, { replace_all })} label="Replace every match" />
        </div>
      ))}
      <Button size="sm" variant="toolbar" className="justify-self-start" onClick={() => onChange([...edits, blankEdit()])}>
        <Symbol name="plus" className="size-3" />
        Add edit
      </Button>
    </Field>
  );
}

function StepFields({ step, index, known, members, onChange, onRemove }: { step: MacroStep; index: number; known: string[]; members: ProjectGroupMember[]; onChange: (s: MacroStep) => void; onRemove: () => void }) {
  const set = (patch: Partial<MacroStep>) => onChange({ ...step, ...patch });
  const repo = step.repo ?? "";
  const chosen = members.find((m) => m.alias.toLowerCase() === repo.toLowerCase())?.alias ?? repo;
  const places: OptionItem[] = [{ value: "", label: "Whole group" }, ...members.map((m) => ({ value: m.alias, label: m.name && m.name !== m.alias ? `${m.name} (${m.alias})` : m.alias }))];
  if (chosen && !members.some((m) => m.alias === chosen)) places.push({ value: chosen, label: `${chosen} (not in this group)` });
  const kind = stepType(step.type);
  const vars = known.map((v) => ({ value: v, label: v }));
  if (step.skip_var && !known.includes(step.skip_var)) vars.push({ value: step.skip_var, label: `${step.skip_var} (not set yet)` });
  return (
    <div className="grid content-start gap-4">
      <div className="flex items-center gap-2.5">
        <MacroTile icon={kind.icon} tone={step.type === "ai" ? "ai" : "accent"} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-ink">{step.title || kind.label}</div>
          <div className="text-[12px] text-muted">
            Step {index + 1} · {kind.about}
          </div>
        </div>
        <Icon icon="trash" label="Remove step" danger onClick={onRemove} />
      </div>
      <div className="grid grid-cols-[9rem_minmax(0,1fr)] gap-3">
        <Field label="Type">
          <OptionSelect flat label="Step type" value={step.type} options={STEP_TYPES.map((t) => ({ value: t.type, label: t.label }))} onValueChange={(type) => onChange(retypeStep(step, type as MacroStepType))} />
        </Field>
        <Field label="Title">
          <Text label="Step title" value={step.title} max={80} placeholder="Optional" onChange={(title) => set({ title })} />
        </Field>
      </div>
      {members.length || repo ? (
        <Field
          label="Run in"
          hint={repo ? "The step runs inside this project, and paths are relative to it." : step.type === "commit" ? "Commits the one project that has changes." : `Start paths with a project, such as ${members[0]?.alias ?? "app"}/file.`}
        >
          <OptionSelect flat label="Run in" value={chosen} options={places} onValueChange={(next) => set({ repo: next })} />
        </Field>
      ) : null}
      {step.type === "shell" ? (
        <Field label="Command" hint="Use an Edit files step to change files.">
          <Area label="Command" mono value={step.command} placeholder="npm test" onChange={(command) => set({ command })} />
        </Field>
      ) : step.type === "script" ? (
        <ScriptFields step={step} set={set} />
      ) : step.type === "edit" ? (
        <EditFields edits={step.edits} onChange={(edits) => set({ edits })} />
      ) : step.type === "commit" ? (
        <Field label="Commit message">
          <Area label="Commit message" value={step.message} placeholder="{message}" onChange={(message) => set({ message })} />
        </Field>
      ) : (
        <>
          <Field label="Prompt">
            <Area label="Prompt" rows={4} value={step.prompt} placeholder="Write a one-sentence commit message for these changes." onChange={(prompt) => set({ prompt })} />
          </Field>
          <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-3">
            <Field label="Input command" hint="One read-only command or pipeline.">
              <Text label="Input command" mono value={step.input_command} placeholder="git diff HEAD" onChange={(input_command) => set({ input_command })} />
            </Field>
            <Field label="Input limit (chars)">
              <Count label="Input limit" value={step.input_limit} max={40000} placeholder="8000" onChange={(input_limit) => set({ input_limit })} />
            </Field>
          </div>
          <Field label="Input text">
            <Area label="Input text" rows={2} value={step.input} placeholder="Optional, such as {notes}" onChange={(input) => set({ input })} />
          </Field>
        </>
      )}
      {known.length ? (
        <p className="m-0 -mt-2 text-[11.5px] text-muted">
          Available:{" "}
          {known.map((v) => (
            <code key={v} className={cn("mr-1.5 font-mono", AI_TEXT)}>{`{${v}}`}</code>
          ))}
        </p>
      ) : null}
      <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-3">
        <Field label={step.type === "ai" ? "Output variable" : "Output variable (optional)"}>
          <Text label="Output variable" mono value={step.output} placeholder="result" onChange={(output) => set({ output })} />
        </Field>
        <Field label="Timeout (seconds)">
          <Count label="Timeout" value={step.timeout} max={3600} placeholder={String(defaultTimeout(step.type))} onChange={(timeout) => set({ timeout })} />
        </Field>
      </div>
      <Field label="Skip if">
        <div className="grid grid-cols-2 gap-3">
          <OptionSelect flat label="Skip if" value={step.skip_if} options={SKIP_OPTIONS} onValueChange={(skip_if) => set({ skip_if, skip_var: skipNeedsVar(skip_if) ? step.skip_var || known[0] || "" : "" })} />
          {skipNeedsVar(step.skip_if) ? <OptionSelect flat label="Skip variable" placeholder="No variables yet" value={step.skip_var} options={vars} onValueChange={(skip_var) => set({ skip_var })} /> : null}
        </div>
      </Field>
      {canRepeat(step.type) ? (
        <div className="grid gap-3 rounded-[10px] bg-ink/[0.03] p-3">
          <Flip on={step.safe_to_repeat} onChange={(on) => set(on ? { safe_to_repeat: true, retries: step.retries || 2 } : { safe_to_repeat: false, retries: 0, retry_delay: 0 })} label="Safe to repeat" hint="Retry after a failure. Also works for polling until a command succeeds." />
          {step.safe_to_repeat ? (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Retries">
                <Count label="Retries" value={step.retries} max={120} placeholder="0" onChange={(retries) => set({ retries })} />
              </Field>
              <Field label="Seconds between tries">
                <Count label="Retry delay" value={step.retry_delay} max={600} placeholder="5" onChange={(retry_delay) => set({ retry_delay })} />
              </Field>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Keys that follow rows as they move, so half-typed lists stay with their row. */
let nextKey = 0;
const keyed = <T,>(row: T) => ({ key: ++nextKey, row });

export function MacroEditor({
  start,
  title,
  saveLabel = "Save",
  projects,
  projectName,
  onSave,
  onClose,
}: {
  start: Macro;
  title: string;
  saveLabel?: string;
  /** Projects to choose from. Leave out to keep the macro where it is. */
  projects?: OptionItem[];
  projectName: string;
  onSave: (macro: Macro) => Promise<unknown>;
  onClose: () => void;
}) {
  const [head, setHead] = useState(start);
  const [params, setParams] = useState(() => start.params.map(keyed));
  const [steps, setSteps] = useState(() => start.steps.map(keyed));
  const [selected, setSelected] = useState(0);
  const [showParams, setShowParams] = useState(false);
  const [adding, setAdding] = useState(false);
  const [dragged, setDragged] = useState(-1);
  const { busy, error, run, setError } = useMacroAction();
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  useEffect(() => {
    let live = true;
    listProjectGroups().then((rows) => live && setGroups(rows ?? []), () => {});
    return () => {
      live = false;
    };
  }, []);
  const members = groups.find((g) => sameProject(g.path, head.project))?.members ?? [];

  const draft: Macro = { ...head, params: params.map((p) => p.row), steps: steps.map((s) => s.row) };
  const [initial] = useState(() => JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== initial;
  const at = Math.min(selected, steps.length - 1);
  const current = steps[at];

  const move = (from: number, to: number) => {
    if (to < 0 || to >= steps.length || from === to) return;
    const held = current?.key;
    const next = moveItem(steps, from, to);
    setSteps(next);
    setSelected(next.findIndex((s) => s.key === held));
  };
  const add = (type: MacroStepType) => {
    setSteps([...steps, keyed(blankStep(type))]);
    setSelected(steps.length);
    setAdding(false);
  };
  const save = async () => {
    const problem = draftProblem(draft);
    if (problem) {
      setError(problem.text);
      if (problem.step >= 0) setSelected(problem.step);
      else if (problem.text.includes("parameter") || problem.text.includes("choice")) setShowParams(true);
      return;
    }
    if (await run(() => onSave(cleanDraft(draft)))) onClose();
  };

  return (
    <Dialog label={title} onClose={onClose} onBackdrop={() => !dirty && onClose()} width="wide" flush className="flex h-[min(760px,calc(100%-2rem))] flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-2 pr-4 pl-6">
        <span className="text-[14px] text-muted">{title}</span>
        {draft.name.trim() ? (
          <>
            <span className="text-muted">/</span>
            <div className="min-w-0 truncate">
              <DialogTitle>{draft.name}</DialogTitle>
            </div>
          </>
        ) : null}
        <IconButton tone="flat" label="Close editor" className="ml-auto" onClick={onClose}>
          <Symbol name="xmark" className="size-3.5" />
        </IconButton>
      </header>
      <div className="grid max-h-[45%] shrink-0 gap-3 overflow-y-auto border-b border-ink/[0.07] px-6 pb-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[14rem_12rem_minmax(0,1fr)]">
          <Field label="Name">
            <Text label="Name" autoFocus={!start.name} max={80} value={head.name} placeholder="Release" onChange={(name) => setHead({ ...head, name })} />
          </Field>
          <Field label="Project">
            {projects ? (
              <OptionSelect flat label="Project" placeholder="Choose a project" value={head.project} options={projects} onValueChange={(project) => {
                if (project !== head.project) setSteps(steps.map((s) => (s.row.repo ? { ...s, row: { ...s.row, repo: "" } } : s)));
                setHead({ ...head, project });
              }} />
            ) : (
              <div className={cn(MACRO_FIELD, "flex items-center text-ink/70")}>
                <span className="truncate">{projectName}</span>
              </div>
            )}
          </Field>
          <Field label="When to use">
            <Text label="When to use" max={600} value={head.description} placeholder="The user asks for a release" onChange={(description) => setHead({ ...head, description })} />
          </Field>
        </div>
        <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
          <Field label="Parameters" className="flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {params.map(({ key, row }) => (
                <button key={key} type="button" onClick={() => setShowParams(!showParams)} className={cn("inline-flex h-8 max-w-56 cursor-pointer items-center gap-1.5 rounded-[8px] bg-ink/[0.05] px-2.5 text-[12px] hover:bg-ink/[0.08]", controlTransition, focusRing)}>
                  <span className="truncate font-mono text-ink">{`{${row.name || "…"}}`}</span>
                  <span className="truncate text-muted">{row.default || (row.type === "string" ? "required" : row.type)}</span>
                </button>
              ))}
              <Button
                variant="toolbar"
                onClick={() => {
                  setParams([...params, keyed(blankParam())]);
                  setShowParams(true);
                }}
              >
                <Symbol name="plus" className="size-3" />
                Add
              </Button>
              {showParams && params.length ? (
                <Button variant="toolbar" onClick={() => setShowParams(false)}>
                  Done
                </Button>
              ) : null}
            </div>
          </Field>
          <Field label="Approval">
            <Segmented look="flat" label="Approval" value={head.ask_first ? "ask" : "auto"} onChange={(v) => setHead({ ...head, ask_first: v === "ask" })} options={[{ id: "auto", label: "Captain may run it" }, { id: "ask", label: "Ask every run" }]} />
          </Field>
        </div>
        {showParams && params.length ? (
          <div className="grid gap-2">
            {params.map(({ key, row }) => (
              <ParamRow key={key} param={row} onChange={(p) => setParams(params.map((x) => (x.key === key ? { key, row: p } : x)))} onRemove={() => setParams(params.filter((x) => x.key !== key))} />
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="flex w-64 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-ink/[0.07] p-3">
          <div className="px-1.5 pb-1.5 text-[13px] font-medium text-ink">Steps</div>
          {steps.map(({ key, row }, i) => {
            const kind = stepType(row.type);
            const on = i === at;
            return (
              <div
                key={key}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", String(i));
                  setDragged(i);
                }}
                onDragEnd={() => setDragged(-1)}
                onDragOver={(e) => dragged >= 0 && e.preventDefault()}
                onDrop={(e) => {
                  if (dragged < 0) return;
                  e.preventDefault();
                  move(dragged, i);
                  setDragged(-1);
                }}
                className={cn("group/step flex shrink-0 items-center rounded-[9px]", on ? (row.type === "ai" ? "macro-ai-row" : "bg-ink/[0.08]") : "hover:bg-ink/[0.04]")}
              >
                <button type="button" aria-current={on} onClick={() => setSelected(i)} className={cn("flex h-12 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[9px] px-2 text-left", focusRing)}>
                  <MacroTile small icon={kind.icon} tone={row.type === "ai" ? "ai" : "plain"} />
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate text-[12.5px] leading-[17px] text-ink", on && "font-medium")}>{row.title || `Step ${i + 1}`}</span>
                    <span className="block truncate text-[11.5px] leading-[15px] text-muted">{[kind.label, stepDetail(row)].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
                <span className={cn("flex shrink-0 flex-col pr-1", on ? "" : "hidden group-hover/step:flex group-focus-within/step:flex")}>
                  <IconButton tone="flat" size="sm" label="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>
                    <Symbol name="chevron.up" className="size-2.5" />
                  </IconButton>
                  <IconButton tone="flat" size="sm" label="Move down" disabled={i === steps.length - 1} onClick={() => move(i, i + 1)}>
                    <Symbol name="chevron.down" className="size-2.5" />
                  </IconButton>
                </span>
              </div>
            );
          })}
          {adding ? (
            <div className="mt-2 grid shrink-0 gap-0.5 rounded-[9px] bg-ink/[0.04] p-1">
              {STEP_TYPES.map((t) => (
                <button key={t.type} type="button" onClick={() => add(t.type)} className={cn("flex h-8 cursor-pointer items-center gap-2 rounded-[7px] px-2 text-left text-[12.5px] text-ink hover:bg-ink/[0.07]", focusRing)}>
                  <Symbol name={t.icon} className={cn("size-3.5", t.type === "ai" ? AI_TEXT : "text-muted")} />
                  {t.label}
                </button>
              ))}
            </div>
          ) : (
            <button type="button" onClick={() => setAdding(true)} className={cn("mt-2 flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[9px] border border-dashed border-ink/20 text-[12.5px] text-ink/75 hover:bg-ink/[0.04]", focusRing)}>
              <Symbol name="plus" className="size-3" />
              Add step
            </button>
          )}
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto px-6 py-5">
          {current ? (
            <StepFields
              key={`${current.key}:${current.row.type}`}
              step={current.row}
              index={at}
              known={varsBefore(draft, at)}
              members={members}
              onChange={(row) => setSteps(steps.map((s) => (s.key === current.key ? { key: s.key, row } : s)))}
              onRemove={() => {
                setSteps(steps.filter((s) => s.key !== current.key));
                setSelected(Math.max(0, Math.min(at, steps.length - 2)));
              }}
            />
          ) : (
            <p className="m-0 py-10 text-center text-[13px] text-muted">Add a step to get started.</p>
          )}
        </div>
      </div>
      <footer className="flex min-h-14 shrink-0 items-center justify-end gap-2 border-t border-ink/[0.07] py-2 pr-4 pl-6">
        <div className="mr-auto min-w-0 flex-1">
          <FeedError text={error} />
        </div>
        <Button variant="toolbar" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>
          {saveLabel}
        </Button>
      </footer>
    </Dialog>
  );
}
