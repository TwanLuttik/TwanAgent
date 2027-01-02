import { useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { ui } from "../connect/parts";
import { useSave } from "../hooks/useSettings";
import { LIMITS, routineDraft, routineDirty, routineFinished, routineProblem, routineSave, type RoutineDraft } from "../lib/settings";
import { dateLabel, isEventTrigger, isOnceTrigger, offsetFor, offsetLabel, readTrigger, tomorrowDate, TRIGGER_KINDS, triggerLabel, writeTrigger, zoneGap, type TriggerForm, type TriggerKind } from "../lib/triggers";
import { haptic } from "../platform/native";
import type { Routine } from "../protocol/types";
import { Field, Pill, Rise, T } from "../ui/controls";
import type { IconName } from "../ui/Icon";
import { Fold, Turn } from "../ui/Motion";
import { C } from "../ui/theme";
import { useEdit } from "./context";
import { Area, confirm, Labeled, Locked, nearLimit, Note, OptionSheet, Problem, Row, st, TextButton, ToggleRow, useLeaveGuard, type OptionGroup } from "./parts";
import { DatePicker, DayPicker, IntervalPicker, TimePicker } from "./When";

const KIND_ICON: Partial<Record<TriggerKind, IconName>> = { once: "calendar", every: "refresh", daily: "clock", weekdays: "clock", weekly: "calendar" };
const iconOf = (k: TriggerKind): IconName => KIND_ICON[k] ?? "bolt";
const kinds = (events: boolean) => TRIGGER_KINDS.filter((k) => isEventTrigger(k.value) === events).map((k) => ({ id: k.value, label: k.label }));
const KINDS: OptionGroup<TriggerKind>[] = [{ title: "Schedule", options: kinds(false) }, { title: "Events", options: kinds(true) }];
const kindLabel = (k: TriggerKind) => TRIGGER_KINDS.find((o) => o.value === k)?.label ?? k;

/** State for the editor, so its page can hold the save button in the footer. */
export function useRoutineEditor(found: Routine | undefined, isNew: boolean, show?: string) {
  // The routine as it was when editing began, so a refresh can't shift the form.
  const [base] = useState(found);
  const [d, setD] = useState<RoutineDraft>(() => {
    const draft = routineDraft(found);
    if (show && isNew) return { ...draft, title: "Check the rollout", prompt: "Look at the error rate since the rollout and tell me if it climbed.", form: { ...draft.form, kind: show as TriggerKind }, quiet: show !== "once" };
    return draft;
  });
  const save = useSave();
  const drop = useRef(useEdit().act.dropDoubt);
  // Leaving this form ends the attempt, so a later routine is never taken for a retry.
  useEffect(() => (isNew ? () => drop.current("routine") : undefined), [isNew]);
  const dirty = routineDirty(d, base);
  const back = useLeaveGuard(dirty);
  const [left, setLeft] = useState(false);
  const leave = () => {
    setLeft(true);
    back();
  };
  return { base, d, setD, save, dirty, leave, left, problem: routineProblem(d, base) };
}
type Editor = ReturnType<typeof useRoutineEditor>;

export function RoutineFoot({ e }: { e: Editor }) {
  const { act, online } = useEdit();
  const { d, base, save, dirty, problem, leave } = e;
  const submit = async () => {
    Keyboard.dismiss();
    if (await save.run(() => act.saveRoutine(routineSave(d, base)))) leave();
  };
  return (
    <View style={{ gap: 8 }}>
      {save.error ? <Problem text={save.error} /> : problem && d.prompt.trim() ? <T style={[st.small, { color: C.warn, textAlign: "center" }]}>{problem}</T> : null}
      <Pill large tone="solid" label="Save routine" busy={save.busy} disabled={!!problem || !online || (!!base && !dirty)} onPress={submit} />
    </View>
  );
}

export function RoutineEditor({ e }: { e: Editor }) {
  const { act, online, show, config } = useEdit();
  const { base, d, setD, save, leave } = e;
  const [kinds, setKinds] = useState(false);
  const [open, setOpen] = useState<"date" | "time" | null>(show === "once" ? "date" : show ? "time" : null);
  const f = d.form;
  const unknown = !!d.kept && !readTrigger(d.kept);
  const event = !unknown && isEventTrigger(f.kind);
  const change = (p: Partial<RoutineDraft>) => {
    save.clear();
    setD((now) => ({ ...now, ...p }));
  };
  const setForm = (p: Partial<TriggerForm>) => {
    save.clear();
    setD((now) => ({ ...now, kept: "", rezone: false, form: { ...now.form, ...p } }));
  };
  const pickKind = (kind: TriggerKind) => {
    const form = { ...f, kind, date: f.date || tomorrowDate(), single: isEventTrigger(kind) && f.single };
    const once = isOnceTrigger(writeTrigger(form));
    // A new one-time check should report back.
    const quiet = !base && once !== isOnceTrigger(writeTrigger(f)) ? !once : d.quiet;
    change({ form, quiet, kept: "", rezone: false });
    setOpen(kind === "once" ? "date" : null);
  };
  const toggle = (k: "date" | "time") => {
    Keyboard.dismiss();
    setOpen(open === k ? null : k);
  };

  const sent = routineSave(d, base).trigger;
  const gap = base && !routineFinished(base) ? zoneGap(base.trigger, base.utc_offset_minutes) : null;
  const clocked = !unknown && !event && f.kind !== "every";
  const gone = !!base && !config.routines.some((r) => r.id === base.id) && !save.busy && !e.left;

  return (
    <View style={{ gap: 18 }}>
      {gone ? <Note icon="alert" tone={C.warn}>This routine was deleted elsewhere.</Note> : null}
      <Labeled label="Title" count={nearLimit(d.title, LIMITS.title)}>
        {base?.locked?.includes("title") ? <Locked text={base.title} /> : <Field accessibilityLabel="Title" value={d.title} maxLength={LIMITS.title} placeholder="Morning check" returnKeyType="next" onChangeText={(title) => change({ title })} />}
      </Labeled>
      <Labeled label="What to do" count={nearLimit(d.prompt, LIMITS.prompt)}>
        {base?.locked?.includes("prompt") ? <Locked text={base.prompt} /> : <Area accessibilityLabel="What to do" rows={3} maxLength={LIMITS.prompt} value={d.prompt} placeholder="Check for failing tests and tell me what broke." onChangeText={(prompt) => change({ prompt })} />}
      </Labeled>
      <Labeled label="When" hint={event ? (f.kind === "new_commit" ? "Checks the current branch every 5 minutes." : "Checks every 5 minutes through the gh CLI, which must be signed in.") : undefined}>
        <View style={ui.cluster}>
          <Row icon={unknown ? "clock" : iconOf(f.kind)} title={unknown ? d.kept : kindLabel(f.kind)} text={unknown ? "This app doesn't know this schedule. Pick another to replace it." : triggerLabel(writeTrigger(f))} go="pick" onPress={() => { Keyboard.dismiss(); setKinds(true); }} />
          {unknown || event ? null : (
            <Rise key={f.kind} from={4}>
              {f.kind === "every" ? <View style={[st.pad, ui.divider]}><IntervalPicker form={f} onChange={setForm} /></View> : null}
              {f.kind === "weekly" ? <View style={[st.pad, ui.divider]}><DayPicker value={f.day} onChange={(day) => setForm({ day })} /></View> : null}
              {f.kind === "once" ? (
                <View style={ui.divider}>
                  <Row icon="calendar" title="Date" value={dateLabel(f.date)} go="none" right={<Turn on={open === "date"} icon="down" to={180} color={C.faint} />} onPress={() => toggle("date")} />
                  <Fold open={open === "date"}><View style={[st.pad, { paddingTop: 0 }]}><DatePicker value={f.date} onChange={(date) => setForm({ date })} /></View></Fold>
                </View>
              ) : null}
              {clocked ? (
                <View style={ui.divider}>
                  <Row icon="clock" title="Time" value={f.time} go="none" right={<Turn on={open === "time"} icon="down" to={180} color={C.faint} />} onPress={() => toggle("time")} />
                  <Fold open={open === "time"}><View style={[st.pad, { paddingTop: 0 }]}><TimePicker value={f.time} onChange={(time) => setForm({ time })} /></View></Fold>
                </View>
              ) : null}
            </Rise>
          )}
        </View>
        {gap && base && (sent === undefined || d.rezone) ? (
          <Note icon="globe" tone={d.rezone ? undefined : C.warn}>
            <T style={[st.small, { color: C.soft }]}>
              {d.rezone ? `Saving moves this to ${f.time} on this phone's clock (${gap.here}).` : `This routine runs on ${gap.stored} time, not this phone's ${gap.here}. Here that's ${gap.local}.`}
            </T>
            <TextButton label={d.rezone ? `Keep ${gap.stored}` : `Use this phone's time`} onPress={() => change({ rezone: !d.rezone })} />
          </Note>
        ) : gap && sent !== undefined && clocked ? (
          <Note icon="globe">{`The new schedule uses this phone's time (${offsetLabel(offsetFor(sent))}) instead of ${gap.stored}.`}</Note>
        ) : null}
      </Labeled>
      <View style={ui.cluster}>
        {event ? (
          <View style={{ borderBottomWidth: 0.5, borderColor: C.hair }}>
            <ToggleRow title="Only the next time" text="Run once, then stop watching." on={f.single} onChange={(single) => {
              const form = { ...f, single };
              change({ form, kept: "", rezone: false, quiet: base ? d.quiet : !single });
            }} />
          </View>
        ) : null}
        <ToggleRow title="Only speak up when needed" text="Stay quiet when a run finds nothing that needs attention." on={d.quiet} onChange={(quiet) => change({ quiet })} />
      </View>
      {base ? (
        <View style={ui.cluster}>
          <Row icon="trash" tint={C.err} color={C.err} title="Delete routine" go="none" disabled={!online} onPress={async () => {
            if (!(await confirm({ title: "Delete routine?", text: `"${base.title || "This routine"}" will stop running.`, yes: "Delete", danger: true }))) return;
            haptic.medium();
            act.deleteRoutine(base.id);
            leave();
          }} />
        </View>
      ) : null}
      <OptionSheet open={kinds} title="When" groups={KINDS} value={unknown ? undefined : f.kind} onPick={pickKind} onClose={() => setKinds(false)} />
    </View>
  );
}
