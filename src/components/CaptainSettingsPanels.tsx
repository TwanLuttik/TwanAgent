import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ONCE_KIND,
  TRIGGER_KINDS,
  WEEKDAYS,
  captainCan,
  isEventTrigger,
  isOnceTrigger,
  precheckFields,
  tomorrowDate,
  readTrigger,
  triggerLabel,
  writeTrigger,
  type CaptainDetail,
  type CaptainMemory,
  type CaptainRoutine,
  type TriggerForm,
  type TriggerKind,
} from "../lib/captain-settings";
import {
  captainError,
  captainRecord,
  deleteCaptainMemory,
  deleteCaptainRoutine,
  loadCaptainDetail,
  onCaptainTouched,
  runCaptainRoutine,
  saveCaptainMemory,
  saveCaptainRoutine,
} from "../lib/captain-store";
import { usePrecheckMacros } from "../hooks/usePrecheckMacros";
import { cn } from "../lib/cn";
import { keepSame } from "../lib/keep-same";
import { formatRelativeAge } from "../lib/relative-time";
import { Symbol } from "./Symbol";
import { Button, IconButton, OptionSelect, Switch } from "./ui";
import { controlTransition, focusRing } from "./ui/styles";

/** Memory, routines, and settings of one captain, refreshed when it changes. Empty id loads nothing. */
/** The last detail read per captain, shown while a fresh one loads. */
const lastDetail = new Map<string, CaptainDetail>();
const DETAILS_KEPT = 8;

function rememberDetail(key: string, next: CaptainDetail): CaptainDetail {
  const kept = keepSame(lastDetail.get(key) ?? next, next);
  lastDetail.delete(key);
  lastDetail.set(key, kept);
  if (lastDetail.size > DETAILS_KEPT) lastDetail.delete(lastDetail.keys().next().value!);
  return kept;
}

/** `remembered` starts from the last read and keeps an unchanged detail as it was. Not for forms filled once. */
export function useCaptainDetail(id: string, home: string, name = "", remembered = false) {
  const key = remembered && id && home ? `${home}\0${id}` : "";
  const [detail, setDetail] = useState<CaptainDetail | null>(() => lastDetail.get(key) ?? null);
  const [error, setError] = useState("");
  const latest = useRef(0);
  const nameRef = useRef(name);
  nameRef.current = name;

  const load = useCallback(
    async (first: boolean) => {
      if (!id || !home) return;
      const turn = ++latest.current;
      try {
        const next = await loadCaptainDetail(id, home, nameRef.current);
        const value = key ? rememberDetail(key, next) : next;
        if (turn !== latest.current) return;
        setDetail(value);
        setError("");
      } catch (e) {
        if (turn !== latest.current || !first) return;
        if (key) {
          lastDetail.delete(key);
          setDetail(null);
        }
        setError(captainError(e));
      }
    },
    [id, home, key],
  );

  useEffect(() => {
    setDetail(lastDetail.get(key) ?? null);
    setError("");
    if (!id || !home) return;
    void load(true);
    let soon: ReturnType<typeof setTimeout> | undefined;
    const stop = onCaptainTouched((touched) => {
      if (touched !== id) return;
      clearTimeout(soon);
      soon = setTimeout(() => void load(false), 200);
    });
    return () => {
      latest.current++;
      clearTimeout(soon);
      stop();
    };
  }, [id, home, key, load]);

  return { detail: detail?.captain.id === id ? detail : (lastDetail.get(key) ?? null), error, reload: () => load(false) };
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(task: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await task();
      return true;
    } catch (e) {
      setError(captainError(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

export function Failure({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="m-0 text-[12px] leading-snug text-err">
      {text}
    </p>
  ) : null;
}

/* The same borderless look as the app settings, in the dialog and in the team pane. */
const FIELD = cn(
  "h-8 w-full min-w-0 rounded-[8px] bg-ink/[0.05] px-2.5 text-[13px] text-ink outline-none placeholder:text-muted hover:bg-ink/[0.08] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);
const AREA = cn(
  "block w-full resize-y rounded-[10px] bg-ink/[0.05] px-3 py-2.5 text-[13px] leading-relaxed text-ink outline-none placeholder:text-muted hover:bg-ink/[0.07] focus-visible:ring-2 focus-visible:ring-accent/30",
  controlTransition,
);
const ITEM = "rounded-[12px] bg-ink/[0.04] px-3.5 py-3";

function Hint({ children }: { children: ReactNode }) {
  return <p className="m-0 text-[12px] leading-relaxed text-muted">{children}</p>;
}

function Labeled({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <div>
        <div className="text-[13px] leading-[1.3] font-medium text-ink">{label}</div>
        {hint ? <div className="mt-px text-[12px] leading-[1.4] text-muted">{hint}</div> : null}
      </div>
      {children}
    </div>
  );
}

function Nothing({ icon, title, text, children }: { icon: string; title: string; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 rounded-[12px] bg-ink/[0.03] px-6 py-9 text-center">
      <Symbol name={icon} className="mb-2 size-5 text-muted" />
      <p className="m-0 text-[13px] font-medium text-ink">{title}</p>
      <p className="m-0 max-w-72 text-[12px] leading-relaxed text-muted">{text}</p>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

function Action({ icon, label, onClick, disabled, danger }: { icon: string; label: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <IconButton tone="flat" label={label} disabled={disabled} onClick={onClick} className={danger ? "hover:text-err!" : ""}>
      <Symbol name={icon} className="size-3.5" />
    </IconButton>
  );
}

export function Toggle({ on, onChange, label, hint }: { on: boolean; onChange: (on: boolean) => void; label: string; hint?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={cn("flex w-full min-w-0 cursor-pointer items-center justify-between gap-4 rounded-[8px] text-left", focusRing)}
    >
      <span className="min-w-0">
        <span className="block text-[13px] leading-[1.3] text-ink">{label}</span>
        {hint ? <span className="mt-px block text-[12px] leading-[1.4] text-muted">{hint}</span> : null}
      </span>
      <Switch on={on} />
    </button>
  );
}

function age(ms: number): string {
  if (!ms) return "";
  const ago = formatRelativeAge(new Date(ms).toISOString());
  return ago === "now" ? "Just now" : `${ago} ago`;
}

export function MemoryPanel({ id, memories }: { id: string; memories: CaptainMemory[] }) {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const { busy, error, run } = useAction();
  async function add() {
    if (!draft.trim() || busy) return;
    if (await run(() => saveCaptainMemory(id, draft))) setDraft("");
  }
  async function keep() {
    if (!editing?.text.trim() || busy) return;
    if (await run(() => saveCaptainMemory(id, editing.text, editing.id))) setEditing(null);
  }
  const searchable = memories.length > 5;
  const needle = searchable ? query.trim().toLowerCase() : "";
  const shown = [...memories].reverse().filter((row) => !needle || row.id === editing?.id || row.text.toLowerCase().includes(needle));
  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        <div className="rounded-[12px] bg-ink/[0.05] transition-shadow focus-within:ring-2 focus-within:ring-accent/30">
          <textarea
            aria-label="New memory"
            rows={2}
            maxLength={1000}
            value={draft}
            placeholder="Something for this captain to remember"
            className="block w-full resize-none bg-transparent px-3.5 pt-3 text-[13px] leading-relaxed text-ink outline-none placeholder:text-muted"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void add();
            }}
          />
          <div className="flex items-center justify-between gap-3 pr-2 pb-2 pl-3.5">
            <span className="min-w-0 text-[12px] text-muted/80">Kept for every future conversation</span>
            <Button size="sm" variant={draft.trim() ? "primary" : "default"} className="shrink-0" disabled={busy || !draft.trim()} onClick={() => void add()}>
              Remember
            </Button>
          </div>
        </div>
        <Failure text={error} />
      </div>
      {memories.length ? (
        <section className="grid gap-2">
          <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 text-[13px] font-medium text-ink">
              Saved <span className="ml-1 font-normal text-muted tabular-nums">{memories.length}</span>
            </h3>
            {searchable ? (
              <input type="search" aria-label="Search memories" placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)} className={cn(FIELD, "max-w-48")} />
            ) : null}
          </div>
          {shown.length === 0 ? <Hint>No memories match that search.</Hint> : null}
          {shown.map((row) =>
            editing?.id === row.id ? (
              <div key={row.id} className={cn(ITEM, "grid gap-2.5")}>
                <textarea
                  aria-label="Edit memory"
                  autoFocus
                  rows={3}
                  maxLength={1000}
                  value={editing.text}
                  className={AREA}
                  onChange={(event) => setEditing({ id: row.id, text: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void keep();
                  }}
                />
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="toolbar" onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" disabled={busy || !editing.text.trim()} onClick={() => void keep()}>
                    Save
                  </Button>
                </div>
              </div>
            ) : (
              <div key={row.id} className={cn(ITEM, "group/memory flex items-start gap-3")}>
                <div className="min-w-0 flex-1 pt-0.5">
                  <p className="m-0 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-ink">{row.text}</p>
                  {row.updated_at ? <p className="m-0 mt-1 text-[11px] text-muted/80">{age(row.updated_at)}</p> : null}
                </div>
                <div className="-my-1 -mr-1.5 flex shrink-0 opacity-50 transition-opacity group-focus-within/memory:opacity-100 group-hover/memory:opacity-100">
                  <Action icon="pencil" label="Edit memory" onClick={() => setEditing({ id: row.id, text: row.text })} />
                  <Action icon="trash" label="Forget" danger disabled={busy} onClick={() => void run(() => deleteCaptainMemory(id, row.id))} />
                </div>
              </div>
            ),
          )}
        </section>
      ) : (
        <Nothing icon="brain" title="No memories yet" text="This captain saves lasting notes on its own as it works. You can add your own above." />
      )}
    </div>
  );
}

export type RoutineDraft = Partial<CaptainRoutine> & { title: string; prompt: string; quiet: boolean; enabled: boolean; form: TriggerForm };

export function draftOf(row?: CaptainRoutine): RoutineDraft {
  return {
    ...row,
    title: row?.title ?? "",
    prompt: row?.prompt ?? "",
    quiet: row?.quiet ?? true,
    enabled: row?.enabled ?? true,
    form: readTrigger(row?.trigger ?? "daily 09:00"),
  };
}

function when(ms: number): string {
  return new Date(ms).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** The form that creates or edits one routine. */
export function RoutineEditor({ id, initial, onClose }: { id: string; initial: RoutineDraft; onClose: () => void }) {
  const [draft, setDraft] = useState<RoutineDraft>(initial);
  const { busy, error, run } = useAction();
  const canOnce = captainCan(captainRecord(id), "follow_up");
  const form = draft.form;
  const setForm = (patch: Partial<TriggerForm>) => setDraft({ ...draft, form: { ...form, ...patch } });
  const event = isEventTrigger(form.kind);
  const once = isOnceTrigger(writeTrigger(form));
  const canCheck = captainCan(captainRecord(id), "routine_precheck");
  const checks = usePrecheckMacros(id, canCheck && !once, draft.precheck_macro ?? "");
  const [checkKind, setCheckKind] = useState(draft.precheck_macro || (draft.precheck ? "command" : "none"));
  const pickCheck = (kind: string) => {
    setCheckKind(kind);
    setDraft({ ...draft, precheck: kind === "command" ? (draft.precheck ?? "") : "", precheck_macro: kind === "command" || kind === "none" ? "" : kind });
  };
  const kinds = canOnce || form.kind === "once" ? [ONCE_KIND, ...TRIGGER_KINDS] : TRIGGER_KINDS;
  const pickKind = (kind: TriggerKind) => {
    const next = { ...form, kind, date: form.date || tomorrowDate() };
    // A new one-time check should report back.
    const quiet = !draft.id && isOnceTrigger(writeTrigger(next)) !== once ? !isOnceTrigger(writeTrigger(next)) : draft.quiet;
    setDraft({ ...draft, quiet, form: next });
  };
  const save = async () => {
    const { form: chosen, ...rest } = draft;
    const trigger = writeTrigger(chosen);
    // Giving a finished follow-up a new time schedules it again.
    const again = Boolean(draft.trigger && isOnceTrigger(draft.trigger) && !draft.enabled && draft.last_run && trigger !== draft.trigger);
    if (await run(() => saveCaptainRoutine(id, { ...rest, ...(canCheck ? precheckFields(rest, once) : {}), enabled: rest.enabled || again, trigger }))) onClose();
  };
  return (
    <div
      className="@container grid gap-5"
      onKeyDown={(event) => {
        // Enter in a field must not submit a form around this.
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
      }}
    >
      <div className="flex items-center gap-1.5">
        <IconButton tone="flat" label="Back to routines" title="Back" className="-ml-1.5" onClick={onClose}>
          <Symbol name="chevron.left" className="size-3" />
        </IconButton>
        <h3 className="m-0 text-[13px] font-semibold text-ink">{draft.id ? "Edit routine" : "New routine"}</h3>
      </div>
      <Labeled label="Title">
        <input aria-label="Title" autoFocus={!draft.id} className={FIELD} value={draft.title} maxLength={80} placeholder="Morning check" onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
      </Labeled>
      <Labeled label="What to do">
        <textarea
          aria-label="What to do"
          rows={5}
          maxLength={4000}
          className={AREA}
          value={draft.prompt}
          placeholder="Check for failing tests and tell me what broke."
          onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
        />
      </Labeled>
      <Labeled
        label="When"
        hint={event ? (form.kind === "new_commit" ? "Checks the current branch every 5 minutes." : "Checks every 5 minutes through the gh CLI, which must be signed in.") : undefined}
      >
        <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
          <OptionSelect flat label="When" value={form.kind} options={kinds} onValueChange={(kind) => pickKind(kind as TriggerKind)} />
          {form.kind === "once" ? <input aria-label="Date" className={FIELD} type="date" value={form.date ?? ""} onChange={(e) => setForm({ date: e.target.value })} /> : null}
          {form.kind === "every" ? (
            <>
              <input aria-label="Every" className={FIELD} type="number" min={form.unit === "m" ? 5 : 1} value={form.count || ""} onChange={(e) => setForm({ count: Number(e.target.value) })} />
              <OptionSelect
                flat
                label="Unit"
                value={form.unit}
                options={[
                  { value: "m", label: "minutes" },
                  { value: "h", label: "hours" },
                ]}
                onValueChange={(unit) => setForm({ unit: unit as "m" | "h" })}
              />
            </>
          ) : event ? null : (
            <>
              {form.kind === "weekly" ? <OptionSelect flat label="Day" value={form.day} options={WEEKDAYS} onValueChange={(day) => setForm({ day })} /> : null}
              <input aria-label="Time" className={FIELD} type="time" value={form.time} onChange={(e) => setForm({ time: e.target.value })} />
            </>
          )}
        </div>
      </Labeled>
      {canCheck && !once ? (
        <Labeled
          label="Check first"
          hint={
            checkKind === "none"
              ? "Skip runs when a quick check finds nothing new."
              : checkKind === "command"
              ? "Runs unattended before each scheduled run. The run is skipped when it prints nothing or the same as last time. A non-zero exit counts as an error."
              : "Runs unattended before each scheduled run. The run is skipped when its last step prints nothing or the same as last time."
          }
        >
          <div className="grid gap-2">
            <OptionSelect
              flat
              label="Check first"
              value={checkKind}
              options={[{ value: "none", label: "No check" }, { value: "command", label: "Shell command" }, ...checks]}
              onValueChange={pickCheck}
            />
            {checkKind === "command" ? (
              <input
                aria-label="Check command"
                className={cn(FIELD, "font-mono")}
                value={draft.precheck ?? ""}
                maxLength={600}
                spellCheck={false}
                placeholder="git status --porcelain"
                onChange={(e) => setDraft({ ...draft, precheck: e.target.value })}
              />
            ) : null}
          </div>
        </Labeled>
      ) : null}
      <div className={cn(ITEM, "grid gap-3")}>
        {event && (canOnce || form.single) ? (
          <Toggle on={Boolean(form.single)} onChange={(single) => setForm({ single })} label="Only the next time" hint="Run once, then stop watching." />
        ) : null}
        <Toggle
          on={draft.quiet}
          onChange={(quiet) => setDraft({ ...draft, quiet })}
          label="Only speak up when needed"
          hint="Stay quiet when a run finds nothing that needs attention."
        />
        {canCheck && !once ? (
          <Toggle
            on={Boolean(draft.full_context)}
            onChange={(full_context) => setDraft({ ...draft, full_context })}
            label="Read the whole chat"
            hint="Off, each run reads only this routine's recent outcomes, which costs less."
          />
        ) : null}
      </div>
      <Failure text={error} />
      <div className="flex justify-end gap-2">
        <Button variant="toolbar" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy || !draft.prompt.trim()} onClick={() => void save()}>
          Save routine
        </Button>
      </div>
    </div>
  );
}

export function RoutinesPanel({ id, routines, remote }: { id: string; routines: CaptainRoutine[]; remote: boolean }) {
  const [draft, setDraft] = useState<RoutineDraft | null>(null);
  const { busy, error, run } = useAction();

  if (draft) return <RoutineEditor id={id} initial={draft} onClose={() => setDraft(null)} />;

  const create = (
    <Button size="sm" className="shrink-0" onClick={() => setDraft(draftOf())}>
      <Symbol name="plus" className="size-3" />
      New routine
    </Button>
  );
  return (
    <div className="@container grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-40 flex-1">
          <Hint>
            Work this captain does on its own. {remote ? "Routines keep running on the server while this app is closed." : "Routines run while TwanAgent is open."}
          </Hint>
        </div>
        {routines.length ? create : null}
      </div>
      <Failure text={error} />
      {routines.length ? (
        <div className="grid grid-cols-1 gap-2">
          {routines.map((row) => {
            const event = isEventTrigger(row.trigger);
            const once = isOnceTrigger(row.trigger);
            const finished = once && !row.enabled && row.last_run > 0;
            const state = finished
              ? row.last_status || "Done"
              : !row.enabled
              ? row.last_status.startsWith("Paused after") ? row.last_status : "Paused"
              : once && !event
              ? "Scheduled"
              : [row.last_status, !event && row.next_run ? `Next: ${when(row.next_run)}` : ""].filter(Boolean).join(" · ") || "Waiting";
            return (
              <div key={row.id} className={cn(ITEM, "grid grid-cols-1 gap-2")}>
                <div className="flex items-start gap-3">
                  <span className={cn("mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-wash", row.enabled ? "text-ink/80" : "text-muted/70")}>
                    <Symbol name={event ? "bolt" : "clock"} className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className={cn("truncate text-[13px] font-medium", row.enabled ? "text-ink" : "text-muted")}>{row.title}</div>
                    <div className="text-[12px] leading-[1.4] text-muted">{triggerLabel(row.trigger)}{row.precheck || row.precheck_macro ? " · checks first" : ""}</div>
                    {row.prompt ? <p className="m-0 mt-1 line-clamp-2 text-[12px] leading-relaxed break-words text-muted/80">{row.prompt}</p> : null}
                  </div>
                  {finished ? null : (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={row.enabled}
                    aria-label={row.title}
                    onClick={() => void run(() => saveCaptainRoutine(id, { ...row, enabled: !row.enabled }))}
                    className={cn("mt-1 flex shrink-0 cursor-pointer rounded-full", focusRing)}
                  >
                    <Switch on={row.enabled} />
                  </button>
                  )}
                </div>
                <div className="-mr-1.5 -mb-1 flex items-center gap-0.5 @sm:pl-10">
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted" title={state}>
                    {state}
                  </span>
                  <Action icon="play" label="Run now" disabled={busy} onClick={() => void run(() => runCaptainRoutine(id, row.id))} />
                  <Action icon="pencil" label="Edit routine" onClick={() => setDraft(draftOf(row))} />
                  <Action icon="trash" label="Delete routine" danger disabled={busy} onClick={() => void run(() => deleteCaptainRoutine(id, row.id))} />
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Nothing icon="clock" title="No routines yet" text="Schedule regular work or react to events. You can also ask for a routine in chat.">
          {create}
        </Nothing>
      )}
    </div>
  );
}
