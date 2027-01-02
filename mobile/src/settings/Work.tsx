import { useEffect, useState } from "react";
import { AppState, Keyboard, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { ui } from "../connect/parts";
import { useAction, useToast } from "../hooks/useAction";
import { leave, shift } from "../hooks/useAnimate";
import { useNow } from "../hooks/useMotion";
import { useSave } from "../hooks/useSettings";
import { ago, capital, count } from "../lib/format";
import { LIMITS, routineBusy, routineFinished, routinesFull, routineState } from "../lib/settings";
import { isEventTrigger, triggerLabel, zoneGap } from "../lib/triggers";
import { haptic } from "../platform/native";
import type { Macro, MacroStepType, Memory, Routine } from "../protocol/types";
import { Glyph, Pill, RowPress, T, type GlyphState } from "../ui/controls";
import { Icon, type IconName } from "../ui/Icon";
import { Fold, Turn } from "../ui/Motion";
import { C, ink } from "../ui/theme";
import { useEdit } from "./context";
import { Area, confirm, confirmDiscard, IconAction, LockNote, nearLimit, Note, Nothing, Problem, Search, st, Toggle, Well } from "./parts";

const since = (at: number, now: number) => {
  const a = ago(at, now);
  return !a ? "" : a === "now" ? "Just now" : /^\d+[mhd]$/.test(a) ? `${a} ago` : a;
};

// ---------- routines ----------

function RoutineCard({ r, now }: { r: Routine; now: number }) {
  const { act, online, go } = useEdit();
  const { busy, run } = useAction();
  const toast = useToast();
  const event = isEventTrigger(r.trigger);
  const finished = routineFinished(r);
  const gap = finished ? null : zoneGap(r.trigger, r.utc_offset_minutes, now);
  const title = r.title || "Routine";
  const edit = () => {
    haptic.tap();
    go({ page: "routines", routine: r.id });
  };
  return (
    <Animated.View layout={shift} exiting={leave} style={ui.cluster}>
      <View style={[st.row, { alignItems: "flex-start", padding: 0, gap: 0 }]}>
        <RowPress onPress={edit} label={`${title}, ${triggerLabel(r.trigger)}`} hint="Edits this routine" style={[st.row, { flex: 1, alignItems: "flex-start" }]}>
          <View style={{ opacity: r.enabled ? 1 : 0.5 }}><Well icon={event ? "bolt" : "clock"} /></View>
          <View style={{ flex: 1, gap: 1 }}>
            <T style={[st.title, !r.enabled && { color: C.dim }]} numberOfLines={2}>{title}</T>
            <T style={[st.small, { color: C.dim }]}>{triggerLabel(r.trigger)}{gap ? ` ${gap.stored}` : ""}</T>
            {gap ? <T style={[st.tiny, { color: C.warn }]}>{gap.local} on this phone</T> : null}
            {r.prompt ? <T style={[st.small, { marginTop: 3 }]} numberOfLines={2}>{r.prompt}</T> : null}
            {r.locked ? <View style={{ marginTop: 4 }}><LockNote text="Edit text on desktop" /></View> : null}
          </View>
        </RowPress>
        {finished ? null : <View style={{ paddingTop: 12, paddingRight: 12 }}><Toggle label={title} on={r.enabled} disabled={!online} onChange={(on) => act.toggleRoutine(r.id, on)} /></View>}
      </View>
      <View style={[st.line, ui.divider, { paddingLeft: 12, paddingRight: 6, paddingVertical: 6 }]}>
        <T style={[st.tiny, { flex: 1 }]} numberOfLines={2}>{routineState(r, now)}</T>
        <Pill icon="play" label="Run now" a11y={`Run ${title} now`} busy={!!busy} disabled={!online} onPress={() => run("go", async () => { await act.runRoutine(r.id); haptic.success(); toast(`Started ${title}`); })} />
        <IconAction icon="trash" label={`Delete ${title}`} disabled={!online} onPress={async () => {
          if (await confirm({ title: "Delete routine?", text: `"${title}" will stop running.`, yes: "Delete", danger: true })) act.deleteRoutine(r.id);
        }} />
      </View>
    </Animated.View>
  );
}

export function RoutinesPage() {
  const { config, go, online, reload } = useEdit();
  const now = useNow(60000);
  const full = routinesFull(config.routines);
  // Hosts don't announce how a run goes, so look again for a while.
  const busy = online && config.routines.some(routineBusy);
  useEffect(() => {
    if (!busy) return;
    let n = 0;
    let t: ReturnType<typeof setTimeout>;
    const next = () => {
      if (n >= 20) return;
      t = setTimeout(() => {
        if (AppState.currentState === "active") reload();
        next();
      }, Math.min(30000, 3000 * 1.3 ** n++));
    };
    next();
    return () => clearTimeout(t);
  }, [busy, reload]);
  const add = <Pill icon="plus" label="New routine" tone="solid" disabled={!online || full} onPress={() => { haptic.tap(); go({ page: "routines", routine: "new" }); }} />;
  if (!config.routines.length) return <Nothing icon="clock" title="No routines yet" text="Schedule regular work or react to events. You can also ask for a routine in chat.">{add}</Nothing>;
  return (
    <View style={{ gap: 10 }}>
      <View style={st.line}>
        <T style={[st.kicker, { flex: 1, paddingLeft: 4 }]}>{full ? `Limit of ${LIMITS.routines} reached` : count(config.routines.length, "routine")}</T>
        {add}
      </View>
      {config.routines.map((r) => <RoutineCard key={r.id} r={r} now={now} />)}
    </View>
  );
}

// ---------- macros ----------

const STEPS: Record<MacroStepType, { label: string; icon: IconName }> = {
  shell: { label: "Shell", icon: "terminal" },
  script: { label: "Script", icon: "code" },
  edit: { label: "Edit files", icon: "pencil" },
  commit: { label: "Commit", icon: "branch" },
  ai: { label: "AI", icon: "sparkle" },
};
const RUNS: Record<string, [string, GlyphState]> = {
  waiting: ["Needs approval", "waiting"],
  running: ["Running", "active"],
  done: ["Succeeded", "done"],
  failed: ["Failed", "failed"],
  stopped: ["Stopped", "stopped"],
  interrupted: ["Interrupted", "stopped"],
  declined: ["Declined", "skipped"],
};

function MacroCard({ m, now, start }: { m: Macro; now: number; start: boolean }) {
  const [open, setOpen] = useState(start);
  const last = m.last_run;
  const [word, glyph] = last ? (RUNS[last.status] ?? [capital(last.status), "todo" as GlyphState]) : ["Never run", "todo" as GlyphState];
  const live = last?.status === "running" || last?.status === "waiting";
  return (
    <View style={ui.cluster}>
      <RowPress onPress={() => { haptic.tap(); setOpen(!open); }} label={`${m.name}, ${word}`} state={{ expanded: open }} style={[st.row, { alignItems: "flex-start" }]}>
        <Well icon="bolt" color={C.accentSoft} />
        <View style={{ flex: 1, gap: 2 }}>
          <T style={st.title} numberOfLines={2}>{m.name || "Macro"}</T>
          {m.description ? <T style={st.small} numberOfLines={open ? undefined : 2}>{m.description}</T> : null}
          <View style={[st.line, { flexWrap: "wrap", marginTop: 4, gap: 6 }]}>
            {last ? <Glyph state={glyph} size={13} /> : null}
            <T style={[st.tiny, last ? { color: C.dim } : null]}>{[word, last && !live ? since(last.at, now) : ""].filter(Boolean).join(" · ")}</T>
            <T style={st.tiny}>· {count(m.steps.length, "step")}</T>
            {m.ask_first ? <LockNote text="Asks first" /> : null}
          </View>
        </View>
        <View style={{ paddingTop: 4 }}><Turn on={open} icon="down" to={180} color={C.faint} /></View>
      </RowPress>
      <Fold open={open}>
        <View style={[st.pad, ui.divider, { gap: 10 }]}>
          {m.steps.map((step, i) => (
            <View key={i} style={[st.line, { gap: 10 }]}>
              <T style={[st.tiny, { width: 16, textAlign: "right", fontVariant: ["tabular-nums"] }]}>{i + 1}</T>
              <Icon name={STEPS[step.type].icon} size={14} color={C.dim} />
              <T style={[st.body, { flex: 1, fontSize: 14, lineHeight: 19 }]}>{step.title || STEPS[step.type].label}</T>
              <T style={st.tiny}>{STEPS[step.type].label}</T>
            </View>
          ))}
          {m.steps.length ? null : <T style={st.small}>No steps.</T>}
        </View>
      </Fold>
    </View>
  );
}

export function MacrosPage() {
  const { config, show } = useEdit();
  const now = useNow(60000);
  if (!config.macros.length) return <Nothing icon="bolt" title="No macros yet" text="Ask this captain to turn repeated work into a macro. You can also make one in Settings on the desktop." />;
  return (
    <View style={{ gap: 10 }}>
      {config.macros.map((m, i) => <MacroCard key={m.id} m={m} now={now} start={show === "open" && i === 0} />)}
      <Note icon="desktop">Run and edit macros in TwanAgent on your desktop.</Note>
    </View>
  );
}

// ---------- memory ----------

export function useMemoryDrafts() {
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string; was: string } | null>(null);
  const changed = !!editing && editing.text.trim() !== editing.was.trim();
  return { draft, setDraft, editing, setEditing, changed, dirty: !!draft.trim() || changed };
}

export function MemoryPage({ d }: { d: ReturnType<typeof useMemoryDrafts> }) {
  const { config, act, online } = useEdit();
  const now = useNow(60000);
  const [query, setQuery] = useState("");
  const adding = useSave();
  const keeping = useSave();
  const { draft, setDraft, editing, setEditing } = d;
  const all = config.memories;
  const full = all.length >= LIMITS.memories;
  const searchable = all.length > 5;
  const needle = searchable ? query.trim().toLowerCase() : "";
  // Hosts list the oldest first.
  const shown = [...all].reverse().filter((m) => !needle || m.id === editing?.id || m.text.toLowerCase().includes(needle));

  const add = async () => {
    if (!draft.trim()) return;
    if (await adding.run(() => act.saveMemory(draft))) {
      setDraft("");
      Keyboard.dismiss();
    }
  };
  const keep = async () => {
    if (!editing?.text.trim()) return;
    if (await keeping.run(() => act.saveMemory(editing.text, editing.id))) setEditing(null);
  };
  const close = async () => {
    if (d.changed && !(await confirmDiscard())) return false;
    setEditing(null);
    keeping.clear();
    return true;
  };
  const edit = async (m: Memory) => {
    haptic.tap();
    if (await close()) setEditing({ id: m.id, text: m.text, was: m.text });
  };

  return (
    <>
      {full ? <Note icon="brain">{`This captain keeps ${LIMITS.memories} memories at most. Forget one to add another.`}</Note> : (
        <View style={{ gap: 8 }}>
          <View style={s.compose}>
            <Area accessibilityLabel="New memory" rows={2} maxLength={LIMITS.memory} value={draft} onChangeText={(v) => { if (!v.trim()) act.dropDoubt("memory"); setDraft(v); adding.clear(); }} placeholder="Something for this captain to remember" editable={!adding.busy} style={s.bare} />
            <View style={[st.line, { paddingLeft: 13, paddingRight: 8, paddingBottom: 8 }]}>
              <T style={[st.tiny, { flex: 1 }]}>{nearLimit(draft, LIMITS.memory) ?? ""}</T>
              <Pill label="Remember" tone={draft.trim() ? "solid" : "plain"} busy={adding.busy} disabled={!draft.trim() || !online} onPress={add} />
            </View>
          </View>
          {adding.error ? <Problem text={adding.error} /> : null}
        </View>
      )}
      {!all.length ? <Nothing icon="brain" title="No memories yet" text="This captain saves lasting notes on its own as it works. You can add your own above." /> : (
        <View style={{ gap: 10 }}>
          <T accessibilityRole="header" style={[st.kicker, { paddingLeft: 4 }]}>Saved <T style={[st.kicker, { color: C.muted, fontWeight: "400" }]}>{all.length}</T></T>
          {searchable ? <Search label="Search memories" value={query} onChange={setQuery} /> : null}
          {shown.length ? null : <T style={[st.small, { paddingLeft: 4 }]}>No memories match that search.</T>}
          {shown.map((m) => (
            <Animated.View key={m.id} layout={shift} exiting={leave} style={ui.cluster}>
              {editing?.id === m.id ? (
                <View style={[st.pad, { gap: 10 }]}>
                  <Area accessibilityLabel="Edit memory" autoFocus rows={3} maxLength={LIMITS.memory} value={editing.text} editable={!keeping.busy} onChangeText={(text) => { setEditing({ ...editing, text }); keeping.clear(); }} />
                  {keeping.error ? <Problem text={keeping.error} /> : null}
                  <View style={st.line}>
                    <T style={[st.tiny, { flex: 1 }]}>{nearLimit(editing.text, LIMITS.memory) ?? ""}</T>
                    <Pill label="Cancel" disabled={keeping.busy} onPress={() => void close()} />
                    <Pill label="Save" tone="solid" busy={keeping.busy} disabled={!editing.text.trim() || !d.changed || !online} onPress={keep} />
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                  <RowPress disabled={m.locked} onPress={() => void edit(m)} label={m.text} hint={m.locked ? undefined : "Edits this memory"} style={[st.pad, { flex: 1, gap: 4, paddingRight: 4 }]}>
                    <T style={st.body}>{m.text}</T>
                    <View style={[st.line, { gap: 10 }]}>
                      {m.updated_at ? <T style={st.tiny}>{since(m.updated_at, now)}</T> : null}
                      {m.locked ? <LockNote /> : null}
                    </View>
                  </RowPress>
                  <View style={{ padding: 6 }}>
                    <IconAction icon="trash" label="Forget" color={C.muted} disabled={!online} onPress={async () => {
                      if (await confirm({ title: "Forget this memory?", text: m.text.length > 140 ? `${m.text.slice(0, 140)}…` : m.text, yes: "Forget", danger: true })) act.forget(m.id);
                    }} />
                  </View>
                </View>
              )}
            </Animated.View>
          ))}
        </View>
      )}
    </>
  );
}

const s = StyleSheet.create({
  compose: { borderRadius: 16, borderCurve: "continuous", backgroundColor: ink(0.06), borderWidth: 1, borderColor: C.hair },
  bare: { backgroundColor: "transparent", borderWidth: 0 },
});
