import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_FOLLOWUPS,
  TRIGGER_KINDS,
  WEEKDAYS,
  isEventTrigger,
  readTrigger,
  triggerLabel,
  writeTrigger,
  type CaptainDetail,
  type CaptainMemory,
  type CaptainRoutine,
  type CaptainRules,
  type CaptainSettings,
  type RuleKey,
  type RuleValue,
  type TriggerForm,
  type TriggerKind,
} from "../lib/captain-settings";
import {
  captainAvailable,
  captainError,
  deleteCaptainMemory,
  deleteCaptainRoutine,
  loadCaptainDetail,
  onCaptainTouched,
  runCaptainRoutine,
  saveCaptainMemory,
  saveCaptainRoutine,
} from "../lib/captain-store";
import { Button, Field, Input, OptionSelect, Switch, Textarea } from "./ui";

/** Memory, routines, and settings of one captain, refreshed when it changes. Empty id loads nothing. */
export function useCaptainDetail(id: string, home: string, name = "") {
  const [detail, setDetail] = useState<CaptainDetail | null>(null);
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
        if (turn !== latest.current) return;
        setDetail(next);
        setError("");
      } catch (e) {
        if (turn === latest.current && first) setError(captainError(e));
      }
    },
    [id, home],
  );

  useEffect(() => {
    setDetail(null);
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
  }, [id, home, load]);

  return { detail: detail?.captain.id === id ? detail : null, error, reload: () => load(false) };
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

function Hint({ children }: { children: ReactNode }) {
  return <p className="m-0 text-[12px] leading-snug text-muted">{children}</p>;
}

function LinkButton({ children, onClick, disabled, danger }: { children: ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`cursor-pointer text-[12px] font-medium text-muted disabled:cursor-default disabled:opacity-50 ${danger ? "hover:text-err" : "hover:text-ink"}`}
    >
      {children}
    </button>
  );
}

export function Toggle({ on, onChange, label, hint }: { on: boolean; onChange: (on: boolean) => void; label: string; hint?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="flex w-full cursor-pointer items-center justify-between gap-3 text-left"
    >
      <span className="min-w-0">
        <span className="block text-[13px] text-ink">{label}</span>
        {hint ? <span className="mt-0.5 block text-[12px] leading-snug text-muted">{hint}</span> : null}
      </span>
      <Switch on={on} />
    </button>
  );
}

const CARD = "grid gap-2 rounded-[8px] border border-line/60 p-2.5";

export function MemoryPanel({ id, memories }: { id: string; memories: CaptainMemory[] }) {
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const { busy, error, run } = useAction();
  async function add() {
    if (!draft.trim() || busy) return;
    if (await run(() => saveCaptainMemory(id, draft))) setDraft("");
  }
  return (
    <div className="grid gap-2.5">
      <Hint>Lasting notes this captain keeps. It saves them itself, and you can edit them here.</Hint>
      <Textarea
        aria-label="New memory"
        rows={2}
        maxLength={1000}
        value={draft}
        placeholder="Something to remember"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void add();
        }}
      />
      <Button type="button" size="sm" className="justify-self-start" disabled={busy || !draft.trim()} onClick={() => void add()}>
        Remember
      </Button>
      <Failure text={error} />
      {[...memories].reverse().map((row) =>
        editing?.id === row.id ? (
          <div key={row.id} className={CARD}>
            <Textarea
              aria-label="Edit memory"
              autoFocus
              rows={3}
              maxLength={1000}
              value={editing.text}
              onChange={(event) => setEditing({ id: row.id, text: event.target.value })}
            />
            <div className="flex gap-3">
              <LinkButton
                disabled={busy || !editing.text.trim()}
                onClick={() =>
                  void run(() => saveCaptainMemory(id, editing.text, row.id)).then((ok) => ok && setEditing(null))
                }
              >
                Save
              </LinkButton>
              <LinkButton onClick={() => setEditing(null)}>Cancel</LinkButton>
            </div>
          </div>
        ) : (
          <div key={row.id} className={CARD}>
            <p className="m-0 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-ink">{row.text}</p>
            <div className="flex gap-3">
              <LinkButton onClick={() => setEditing({ id: row.id, text: row.text })}>Edit</LinkButton>
              <LinkButton danger disabled={busy} onClick={() => void run(() => deleteCaptainMemory(id, row.id))}>
                Forget
              </LinkButton>
            </div>
          </div>
        ),
      )}
    </div>
  );
}

type RoutineDraft = Partial<CaptainRoutine> & { title: string; prompt: string; quiet: boolean; enabled: boolean; form: TriggerForm };

function draftOf(row?: CaptainRoutine): RoutineDraft {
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

export function RoutinesPanel({ id, routines, remote }: { id: string; routines: CaptainRoutine[]; remote: boolean }) {
  const [draft, setDraft] = useState<RoutineDraft | null>(null);
  const { busy, error, run } = useAction();

  if (draft) {
    const form = draft.form;
    const setForm = (patch: Partial<TriggerForm>) => setDraft({ ...draft, form: { ...form, ...patch } });
    const event = isEventTrigger(form.kind);
    const save = async () => {
      const { form: chosen, ...rest } = draft;
      if (await run(() => saveCaptainRoutine(id, { ...rest, trigger: writeTrigger(chosen) }))) setDraft(null);
    };
    return (
      <div
        className="grid gap-3"
        onKeyDown={(event) => {
          // Enter in a field must not submit the settings form around this.
          if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
        }}
      >
        <Field label="Title">
          <Input value={draft.title} maxLength={80} placeholder="Morning check" onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
        </Field>
        <Field label="What to do">
          <Textarea
            rows={4}
            maxLength={4000}
            value={draft.prompt}
            placeholder="Check for failing tests and tell me what broke."
            onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
          />
        </Field>
        <Field
          label="When"
          hint={event ? (form.kind === "new_commit" ? "Checks the current branch every 5 minutes." : "Checks every 5 minutes through the gh CLI, which must be signed in.") : undefined}
        >
          <OptionSelect label="When" value={form.kind} options={TRIGGER_KINDS} onValueChange={(kind) => setForm({ kind: kind as TriggerKind })} />
        </Field>
        {form.kind === "every" ? (
          <div className="grid grid-cols-2 items-end gap-2">
            <Field label="Every">
              <Input type="number" min={form.unit === "m" ? 5 : 1} value={form.count || ""} onChange={(e) => setForm({ count: Number(e.target.value) })} />
            </Field>
            <OptionSelect
              label="Unit"
              value={form.unit}
              options={[
                { value: "m", label: "minutes" },
                { value: "h", label: "hours" },
              ]}
              onValueChange={(unit) => setForm({ unit: unit as "m" | "h" })}
            />
          </div>
        ) : event ? null : (
          <div className="grid grid-cols-2 gap-2">
            {form.kind === "weekly" ? (
              <Field label="Day">
                <OptionSelect label="Day" value={form.day} options={WEEKDAYS} onValueChange={(day) => setForm({ day })} />
              </Field>
            ) : null}
            <Field label="Time">
              <Input type="time" value={form.time} onChange={(e) => setForm({ time: e.target.value })} />
            </Field>
          </div>
        )}
        <Toggle on={draft.quiet} onChange={(quiet) => setDraft({ ...draft, quiet })} label="Only speak up when something needs attention" />
        <Failure text={error} />
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="primary" disabled={busy || !draft.prompt.trim()} onClick={() => void save()}>
            Save routine
          </Button>
          <Button type="button" size="sm" onClick={() => setDraft(null)}>
            Back
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-2.5">
      <Hint>
        Work this captain does on its own. You can also ask for a routine in chat.{" "}
        {remote ? "Routines keep running on the server while this app is closed." : "Routines run while TwanAgent is open."}
      </Hint>
      <Button type="button" size="sm" className="justify-self-start" onClick={() => setDraft(draftOf())}>
        New routine
      </Button>
      <Failure text={error} />
      {routines.map((row) => (
        <div key={row.id} className={CARD}>
          <Toggle
            on={row.enabled}
            label={row.title}
            hint={triggerLabel(row.trigger)}
            onChange={(enabled) => void run(() => saveCaptainRoutine(id, { ...row, enabled }))}
          />
          <Hint>
            {!row.enabled
              ? "Paused"
              : [row.last_status, !isEventTrigger(row.trigger) && row.next_run ? `Next: ${when(row.next_run)}` : ""].filter(Boolean).join(" · ") || "Waiting"}
          </Hint>
          <div className="flex gap-3">
            <LinkButton disabled={busy} onClick={() => void run(() => runCaptainRoutine(id, row.id))}>
              Run now
            </LinkButton>
            <LinkButton onClick={() => setDraft(draftOf(row))}>Edit</LinkButton>
            <LinkButton danger disabled={busy} onClick={() => void run(() => deleteCaptainRoutine(id, row.id))}>
              Delete
            </LinkButton>
          </div>
        </div>
      ))}
    </div>
  );
}

type Update = (patch: Partial<CaptainSettings>) => void;

function Choices({ label, empty, options, value, onChange }: { label: string; empty: string; options: string[]; value: string[] | null; onChange: (next: string[] | null) => void }) {
  const all = [...new Set([...options, ...(value ?? [])])];
  return (
    <div className="grid gap-2">
      <Toggle
        on={value === null}
        label={`All ${label}`}
        hint={`Whatever this project has enabled. Turn off to pick.`}
        onChange={(on) => onChange(on ? null : options)}
      />
      {value === null ? null : all.length ? (
        <div className="grid max-h-36 gap-x-3 gap-y-1.5 overflow-auto rounded-[8px] border border-line/60 p-2.5 grid-cols-2">
          {all.map((name) => (
            <label key={name} className="flex min-w-0 cursor-pointer items-center gap-2 text-[12px] text-ink">
              <input
                type="checkbox"
                checked={value.includes(name)}
                onChange={(event) => onChange(event.target.checked ? [...value, name] : value.filter((item) => item !== name))}
              />
              <span className="truncate" title={name}>
                {name}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <Hint>{empty}</Hint>
      )}
    </div>
  );
}

export function JobField({ value, onChange }: { value: string; onChange: (job: string) => void }) {
  return (
    <Field label="Job" hint="Standing instructions this captain follows in every conversation.">
      <Textarea rows={4} maxLength={6000} value={value} placeholder="What is this captain responsible for?" onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}

export function BehaviorPanel({ home, settings, models, onChange }: { home: string; settings: CaptainSettings; models: { id?: string; name?: string }[]; onChange: Update }) {
  const [available, setAvailable] = useState<{ skills: string[]; connectors: string[] }>({ skills: [], connectors: [] });
  useEffect(() => {
    let gone = false;
    captainAvailable(home)
      .then((next) => !gone && setAvailable(next))
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [home]);
  const choices = models.filter((row) => row.id).map((row) => ({ value: row.id!, label: row.name?.trim() || row.id! }));
  if (settings.model && !choices.some((row) => row.value === settings.model)) choices.push({ value: settings.model, label: settings.model });
  const followups = String(settings.max_followups ?? DEFAULT_FOLLOWUPS);
  return (
    <div className="grid gap-4">
      <JobField value={settings.job} onChange={(job) => onChange({ job })} />
      <div className="grid grid-cols-2 items-start gap-3">
        <Field label="Model">
          <OptionSelect
            label="Model"
            value={settings.model}
            options={[{ value: "", label: "Same as the chat" }, ...choices]}
            onValueChange={(model) => onChange({ model })}
          />
        </Field>
        <Field label="Automatic follow-ups" hint="How often it continues by itself after a member finishes.">
          <OptionSelect
            label="Automatic follow-ups"
            value={followups}
            options={[...new Set([0, 1, 2, 4, 6, 8, 12, Number(followups)])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: n ? String(n) : "Off" }))}
            onValueChange={(n) => onChange({ max_followups: Number(n) })}
          />
        </Field>
      </div>
      <Choices label="skills" empty="This project has no skills enabled." options={available.skills ?? []} value={settings.skills} onChange={(skills) => onChange({ skills })} />
      <Choices label="connectors" empty="This project has no MCP servers enabled." options={available.connectors ?? []} value={settings.connectors} onChange={(connectors) => onChange({ connectors })} />
      <Toggle on={!settings.muted} label="Notifications" hint="Show a notice when this captain has news." onChange={(on) => onChange({ muted: !on })} />
    </div>
  );
}

const RULES: { key: RuleKey; label: string; fallback: string }[] = [
  { key: "shell", label: "Shell commands", fallback: "Follow chat" },
  { key: "edits", label: "Builder file edits", fallback: "Follow chat" },
  { key: "commit", label: "Builder commits", fallback: "Follow chat" },
  { key: "mcp", label: "MCP tools", fallback: "Follow chat" },
  { key: "routines", label: "Creating routines", fallback: "Follow chat" },
  { key: "handoff", label: "Handing work to other captains", fallback: "Follow chat" },
];

export type RuleLists = { allow: string; ask: string };

export function RulesPanel({ rules, lists, onChange, onLists }: { rules: CaptainRules; lists: RuleLists; onChange: (rules: CaptainRules) => void; onLists: (lists: RuleLists) => void }) {
  return (
    <div className="grid gap-3">
      <Hint>These apply to the captain and its team, including background work. Read-only mode still blocks changes and shell.</Hint>
      {RULES.map((rule) => (
        <div key={rule.key} className="grid grid-cols-[minmax(0,1fr)_160px] items-center gap-3">
          <span className="text-[13px] text-ink">{rule.label}</span>
          <OptionSelect
            label={rule.label}
            value={rules[rule.key]}
            options={[
              { value: "", label: rule.fallback },
              { value: "allow", label: "Allow" },
              { value: "ask", label: "Ask me" },
              { value: "deny", label: "Block" },
            ]}
            onValueChange={(value) => onChange({ ...rules, [rule.key]: value as RuleValue })}
          />
        </div>
      ))}
      <Field label="Always allow commands starting with" hint="One per line. Never applies to chained or redirected commands.">
        <Textarea rows={3} className="font-mono" value={lists.allow} placeholder="cargo test" onChange={(event) => onLists({ ...lists, allow: event.target.value })} />
      </Field>
      <Field label="Always ask before commands containing" hint="One per line.">
        <Textarea rows={3} className="font-mono" value={lists.ask} placeholder="git push" onChange={(event) => onLists({ ...lists, ask: event.target.value })} />
      </Field>
    </div>
  );
}
