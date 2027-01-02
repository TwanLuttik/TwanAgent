import { memo, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useConfirm } from "../hooks/useAction";
import { useClient } from "../hooks/useClient";
import { useNow } from "../hooks/useMotion";
import { planDone, readCard } from "../lib/cards";
import { continuePlanText, GRACE_MS, planFinished, reportLead, runActive, runActivity, runNow, shortSpan, STEP_NOTE, stepState, teamFacts, type RunNow, type RunState } from "../lib/feed";
import { capital, count, span } from "../lib/format";
import { docsIn, plain, unmarked } from "../lib/markdown";
import { haptic } from "../platform/native";
import type { FeedItem, Plan, Run, StepState } from "../protocol/types";
import { Breathing, Glyph, RoleMark, T, type GlyphState } from "../ui/controls";
import { DocChips, DocPath, Linked, Marked, Preview, useDocs, useDocsIn } from "../ui/DocLinks";
import { Icon } from "../ui/Icon";
import { Markdown } from "../ui/Markdown";
import { Fold } from "../ui/Motion";
import { alpha, C, ink, mono } from "../ui/theme";
import { bits, Chevron, Chip, Panel, useActions, useFeedNow, useFold, useLatch } from "./Bits";
import { ResultCard } from "./Cards";
import { Images } from "./Images";
import { Holdable } from "./MessageMenu";
import { ApprovalCard } from "./Prompts";

// ---------- Plans ----------

const BAR: Record<StepState, string> = { done: C.ok, skipped: ink(0.25), todo: ink(0.1), working: C.accent, checking: C.accent, queued: alpha(C.accent, 0.4), waiting: C.warn, failed: C.err, stopped: ink(0.35), paused: ink(0.35) };
const GLYPH: Record<StepState, GlyphState> = { done: "done", skipped: "skipped", todo: "todo", working: "active", checking: "active", queued: "todo", waiting: "waiting", failed: "failed", stopped: "stopped", paused: "stopped" };

function Bar({ colors, width = 44 }: { colors: string[]; width?: number }) {
  return (
    <View style={{ width, flexDirection: "row", gap: colors.length > 8 ? 0 : 2, height: 3, borderRadius: 2, overflow: "hidden" }}>
      {colors.map((c, i) => <View key={i} style={{ flex: 1, backgroundColor: c, borderRadius: colors.length > 8 ? 0 : 2 }} />)}
    </View>
  );
}

function Steps({ plan, moving, live }: { plan: Plan; moving: boolean; live?: boolean }) {
  const { openMember } = useActions();
  const now = useFeedNow();
  return (
    <View>
      {plan.steps.map((st, i) => {
        const state = stepState(st, moving);
        const lead = state !== "done" && state !== "skipped" && state !== "todo";
        const id = live ? st.member_id || [...now.members.values()].find((m) => m.name.toLowerCase() === st.member?.toLowerCase())?.id : undefined;
        const m = state === "working" && id ? now.members.get(id) : undefined;
        const own = m ? now.runs.get(m.id)?.plan : null;
        const note = !live || !lead ? "" : m?.status === "working" ? [own?.steps.find((x) => x.status === "active")?.text || m.activity, own ? `${planDone(own)}/${own.steps.length}` : ""].filter(Boolean).join(" · ") : STEP_NOTE[state] ?? "";
        return (
          <View key={i} style={s.step}>
            <View style={{ paddingTop: 3 }}><Glyph state={GLYPH[state]} size={14} /></View>
            <View style={{ flex: 1 }}>
              <T style={[s.stepText, lead && { color: C.ink, fontWeight: "600" }, (state === "done" || state === "skipped") && { color: C.muted }, state === "skipped" && { textDecorationLine: "line-through" }]}><Linked text={st.text} /></T>
              {note ? <T style={[bits.meta, state === "waiting" && { color: C.warn }, state === "failed" && { color: C.err }]} numberOfLines={1}>{note}</T> : null}
            </View>
            {st.member ? (
              <Pressable disabled={!id} hitSlop={8} accessibilityRole={id ? "button" : undefined} onPress={() => id && openMember(id)} accessibilityLabel={id ? `Open ${st.member}` : st.member} style={({ pressed }) => [s.who, id ? { backgroundColor: ink(pressed ? 0.16 : 0.08) } : null]}>
                <T style={[bits.meta, id ? { color: C.soft } : null]} numberOfLines={1}>{st.member}</T>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

export function PlanCard({ f }: { f: Extract<FeedItem, { kind: "plan" }> }) {
  const { send } = useActions();
  const done = planFinished(f.plan);
  const [open, toggle] = useFold(f.current && !done);
  const [sent, latch] = useLatch();
  const paused = f.current && !f.moving && !done;
  const titled = useDocsIn(f.plan.title);
  return (
    <Panel style={!open && { alignSelf: "flex-start", maxWidth: "100%" }}>
      <Pressable onPress={toggle} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Plan: ${f.plan.title}`} style={({ pressed }) => [s.planHead, pressed && { backgroundColor: ink(0.05) }]}>
        {done ? <Glyph state="done" size={15} /> : <Icon name="plan" size={15} color={C.muted} />}
        <T style={[bits.title, { fontSize: 13.5 }, open && { flex: 1 }]} numberOfLines={1}>{f.plan.title}</T>
        {paused ? <T style={bits.meta}>Paused</T> : null}
        {done ? null : <Bar colors={f.plan.steps.map((st) => BAR[stepState(st, f.moving)])} />}
        <T style={bits.meta}>{planDone(f.plan)}/{f.plan.steps.length}</T>
        <Chevron open={open} />
      </Pressable>
      <Fold open={open} style={{ paddingHorizontal: 12, paddingBottom: 9 }}>
          {/* The header folds the plan, so files named in its title open from here. */}
          <DocChips docs={titled} style={{ marginBottom: 6 }} />
          <Steps plan={f.plan} moving={f.moving} live />
          {paused && send ? (
            <View style={[bits.chips, { justifyContent: "flex-end" }]}>
              <Chip icon="play" label="Continue" color={C.ink} disabled={sent} onPress={() => { latch(); haptic.light(); send(continuePlanText(f.plan)); }} />
            </View>
          ) : null}
      </Fold>
    </Panel>
  );
}

// ---------- Team ----------

const OUTCOME: Partial<Record<RunState, [string, GlyphState]>> = { done: ["Done", "done"], failed: ["Failed", "failed"], stopped: ["Stopped", "stopped"], lost: ["Interrupted", "skipped"] };
const RUN_BAR: Record<RunState, string> = { done: C.ok, failed: C.err, waiting: C.warn, working: C.accent, queued: ink(0.1), stopped: ink(0.3), lost: ink(0.3) };

export const TeamCard = memo(function TeamCard({ runs }: { runs: Run[] }) {
  const now = useFeedNow();
  const [mountedAt] = useState(Date.now);
  const [, expire] = useState(0);
  const states = runs.map((r) => runNow(r, now.members, now.approvals, now.busy, mountedAt));
  const unsettled = runs.some((r, i) => !r.outcome && !states[i].live && states[i].state === "working");
  useEffect(() => {
    if (!unsettled) return;
    const t = setTimeout(() => expire((n) => n + 1), GRACE_MS + 500);
    return () => clearTimeout(t);
  }, [unsettled]);
  const tone = states.some((x) => x.state === "waiting") ? C.warn : undefined;
  if (runs.length === 1)
    return (
      <Panel tone={tone}>
        <RunRow run={runs[0]} now={states[0]} grouped={false} />
      </Panel>
    );
  const { facts, finished } = teamFacts(states.map((x) => x.state));
  return (
    <Panel tone={tone}>
      <View style={[bits.row, s.groupHead]}>
        <View style={{ width: 22, alignItems: "center" }}><Icon name="team" size={15} color={C.muted} /></View>
        <T style={{ fontSize: 12.5, lineHeight: 16, fontWeight: "600", color: C.soft }}>{runs.length} members</T>
        <T style={[bits.meta, { flex: 1 }]} numberOfLines={1}>{facts}</T>
        <Bar colors={states.map((x) => RUN_BAR[x.state])} />
        <T style={bits.meta}>{finished}/{runs.length} done</T>
      </View>
      {runs.map((r, i) => (
        <View key={r.key} style={{ borderTopWidth: 1, borderColor: C.hair }}>
          <RunRow run={r} now={states[i]} grouped />
        </View>
      ))}
    </Panel>
  );
});

function Clock({ from }: { from: number }) {
  const now = useNow(1000);
  return from ? <T style={bits.meta}>{span(now - from)}</T> : null;
}

function Stop({ id, name }: { id: string; name: string }) {
  const client = useClient();
  const { phase, press } = useConfirm(() => client.stopWork(id));
  return (
    <Pressable onPress={press} hitSlop={8} accessibilityRole="button" accessibilityLabel={phase === "confirm" ? `Confirm stopping ${name}` : `Stop ${name}`} style={[s.stop, phase !== "idle" && { backgroundColor: C.err, paddingHorizontal: 9 }]}>
      {phase === "idle" ? <Icon name="stop" size={10} color={C.dim} /> : <T style={{ fontSize: 12, lineHeight: 16, fontWeight: "600", color: "#fff" }}>{phase === "confirm" ? "Stop" : "Stopping"}</T>}
    </Pressable>
  );
}

function NoteLine({ from, text }: { from: string; text: string }) {
  const [open, toggle] = useFold();
  // Only a note that may hide a document past its fourth line unfolds.
  const clips = useDocsIn(text).length > 0 && text.length > 120;
  return (
    <View>
      <T style={bits.line} numberOfLines={open ? undefined : 4}>
        <T style={[bits.line, { color: C.soft, fontWeight: "600" }]}>{from || "You"} </T>
        <Preview text={text} />
      </T>
      {clips ? <View style={bits.chips}><Chip fold={open} label={open ? "Show less" : "Full note"} onPress={toggle} /></View> : null}
    </View>
  );
}

function RunRow({ run, now, grouped }: { run: Run; now: RunNow; grouped: boolean }) {
  const { tint, send, openMember } = useActions();
  const { state, live } = now;
  const on = runActive(state);
  const role = run.role || live?.role || "";
  const cards = useMemo(() => run.cards.flatMap((c) => readCard(c) ?? []), [run.cards]);
  const choosing = role === "reviewer" && cards.some((c) => c.kind === "findings" && c.after === "open");
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  const body = !grouped || (unfolded ?? (state === "waiting" || choosing || run.stands));
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const showAll = expanded ?? (grouped ? !!unfolded || run.stands : run.stands);
  const [drawer, setDrawer] = useState("");
  const toggle = (d: string) => { haptic.tap(); setDrawer(drawer === d ? "" : d); };

  const full = run.report.trim();
  const bare = /^(stopped|done|failed)\.?$/i.test(full);
  const docs = useDocs();
  const { lead, more, marked } = useMemo(() => reportLead(full, docs), [full, docs]);
  const reporting = !on && !!full && !bare;
  const outcome = OUTCOME[state];
  const took = run.started_at && run.ended_at ? run.ended_at - run.started_at : 0;
  const label = capital(role);
  const tag = run.by_user ? "Continued by you" : run.resumed ? "Continued" : label && label !== run.name ? label : "";
  const planDocs = useMemo(() => (run.plan ? docsIn([run.plan.title, ...run.plan.steps.map((x) => x.text)].join("\n\n"), docs) : []), [run.plan, docs]);
  const titled = useDocsIn(run.plan?.title ?? "");
  const plan = on || planDocs.length ? run.plan : null;
  const current = plan?.steps.find((x) => x.status === "active");
  const w = run.work;
  const files = w.files || w.paths.length;
  const open = run.id ? () => openMember(run.id) : undefined;
  const head = grouped ? () => { haptic.tap(); setUnfolded(!body); } : open;

  return (
    <View style={[s.run, grouped && { paddingVertical: 8 }]}>
      <View style={bits.row}>
        <Pressable disabled={!head} onPress={head} accessibilityRole="button" accessibilityLabel={grouped ? run.name : `Open ${run.name}`} accessibilityState={grouped ? { expanded: body } : undefined} style={({ pressed }) => [bits.row, { flex: 1, minHeight: 32 }, pressed && { opacity: 0.6 }]}>
          <RoleMark role={role} name={run.name} size={22} />
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 7 }}>
              <T style={bits.title} numberOfLines={1}>{run.name}</T>
              {tag ? <T style={[bits.meta, { flexShrink: 2 }]} numberOfLines={1}>{tag}</T> : null}
            </View>
            {state === "working" ? <Breathing style={bits.line} lines={1}>{runActivity(run, now)}</Breathing>
              : state === "queued" ? <T style={bits.line} numberOfLines={1}>{runActivity(run, now)}</T>
              : state === "waiting" ? <T style={[bits.line, { color: C.warn, fontWeight: "500" }]}>Needs your approval</T>
              : !body ? <T style={bits.line} numberOfLines={1}>{bare || !full ? outcome?.[0] : marked ? unmarked(lead) : plain(lead)}</T> : null}
          </View>
          {on ? (
            <>
              {live && state !== "queued" ? <Clock from={live.started_at} /> : null}
              {state === "working" ? <Glyph state="active" size={15} /> : state === "queued" ? <Glyph state="todo" size={15} /> : null}
            </>
          ) : outcome ? (
            <View style={[bits.row, { gap: 6 }]}>
              {took >= 1000 && !grouped ? <T style={bits.meta}>{shortSpan(took)}</T> : null}
              {state !== "done" ? <T style={[bits.meta, state === "failed" && { color: C.err }]}>{outcome[0]}</T> : null}
              <Glyph state={outcome[1]} size={15} />
            </View>
          ) : null}
          {grouped ? <Chevron open={body} /> : open && !live ? <Icon name="right" size={13} color={C.faint} /> : null}
        </Pressable>
        {live ? <Stop id={live.id} name={run.name} /> : null}
      </View>

      {now.approvals.map((a) => <ApprovalCard key={a.id} a={a} inline />)}

      {!body && plan ? (
        <View style={[bits.row, { paddingLeft: 30 }]}>
          <Bar colors={plan.steps.map((x) => BAR[stepState(x, true)])} />
          <T style={bits.meta}>{planDone(plan)}/{plan.steps.length}</T>
          <T style={[bits.meta, { flex: 1 }]} numberOfLines={1}>{current?.text}</T>
        </View>
      ) : null}

      <Fold open={body} gap={8} style={{ gap: 8 }}>
          {!reporting ? (
            run.task ? (
              drawer === "task" ? (
                <View>
                  <Holdable text={run.task} who={run.name} at={run.started_at}><Markdown text={run.task} size={13.5} /></Holdable>
                  <View style={bits.chips}><Chip fold label="Show less" onPress={() => toggle("task")} /></View>
                </View>
              ) : (
                <Pressable onPress={() => toggle("task")} accessibilityHint="Shows the whole task">
                  <T style={bits.line} numberOfLines={2}><Preview text={run.task.slice(0, 600)} /></T>
                </Pressable>
              )
            ) : null
          ) : (
            <Holdable text={full} who={run.name} at={run.ended_at} style={{ gap: 6 }}>
              {run.by_user && run.task ? <NoteLine from="" text={run.task} /> : null}
              {state === "failed" ? <T style={{ fontSize: 14, lineHeight: 20, color: C.soft }}>{showAll || !more ? <Linked text={full} /> : marked ? <Marked text={lead} /> : <Preview text={lead} />}</T> : <Markdown text={showAll ? full : lead} marked={!showAll && marked} size={14} />}
            </Holdable>
          )}

          {(on || showAll || !more) && run.notes.length ? <View style={s.notes}>{run.notes.map((n, i) => <NoteLine key={i} {...n} />)}</View> : null}

          {plan ? (
            <View style={[bits.drawer, { paddingVertical: 0 }]}>
              <Pressable onPress={() => toggle("plan")} accessibilityState={{ expanded: drawer === "plan" }} style={[bits.row, { minHeight: 40 }]}>
                <Icon name="plan" size={14} color={C.muted} />
                <T style={[bits.line, { flex: 1, color: C.soft }]} numberOfLines={1}>{drawer === "plan" || !current ? plan.title : current.text}</T>
                <Bar colors={plan.steps.map((x) => BAR[stepState(x, true)])} width={36} />
                <T style={bits.meta}>{planDone(plan)}/{plan.steps.length}</T>
                <Chevron open={drawer === "plan"} size={12} />
              </Pressable>
              <Fold open={drawer === "plan"} style={{ paddingBottom: 8 }}><DocChips docs={titled} style={{ marginBottom: 6 }} /><Steps plan={plan} moving={on} /></Fold>
            </View>
          ) : null}

          {cards.map((c, i) => <ResultCard key={i} card={c} color={tint.mark} onSend={send} from={run.name} nested />)}
          {run.images.length ? <Images images={run.images} small /> : null}

          <View style={[bits.chips, { marginBottom: -4 }]}>
            {reporting && more ? <Chip fold={showAll} label={showAll ? "Show less" : "Full report"} onPress={() => { haptic.tap(); setExpanded(!showAll); }} /> : null}
            {files ? (
              <Chip icon="pencil" label={count(files, "file")} on={drawer === "files"} onPress={w.paths.length ? () => toggle("files") : undefined}>
                {w.additions ? <T style={[bits.meta, { color: C.ok }]}>+{w.additions}</T> : null}
                {w.deletions ? <T style={[bits.meta, { color: C.err }]}>−{w.deletions}</T> : null}
              </Chip>
            ) : null}
            {w.checks.map((c) => <Chip key={c.kind} icon={c.ok ? "check" : "close"} color={c.ok ? C.ok : C.err} label={c.label} />)}
            {w.steps && !grouped ? <Chip icon="list" label={count(w.steps, "step")} onPress={open} /> : null}
            {reporting && run.task ? <Chip label="Task" on={drawer === "task"} onPress={() => toggle("task")} /> : null}
            {open && (grouped || (live && !w.steps)) ? <View style={{ marginLeft: "auto" }}><Chip icon="forward" label="Details" onPress={open} /></View> : null}
          </View>
          <Fold open={drawer === "task" && reporting} gap={8} style={bits.drawer}><Holdable text={run.task} who={run.name} at={run.started_at}><Markdown text={run.task} size={13} /></Holdable></Fold>
          <Fold open={drawer === "files"} gap={8} style={[bits.drawer, { gap: 4 }]}>
              {w.paths.map((p) => docs?.get(p) ? <DocPath key={p} doc={docs.get(p)!} path={p} style={{ marginVertical: 2 }} /> : <T key={p} selectable numberOfLines={1} ellipsizeMode="head" style={{ fontFamily: mono, fontSize: 12, lineHeight: 17, color: C.soft }}>{p}</T>)}
          </Fold>
      </Fold>
    </View>
  );
}

const s = StyleSheet.create({
  planHead: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, paddingHorizontal: 12 },
  step: { flexDirection: "row", gap: 9, paddingVertical: 4, alignItems: "flex-start" },
  stepText: { fontSize: 13.5, lineHeight: 20, color: C.dim },
  who: { maxWidth: "38%", paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
  groupHead: { minHeight: 36, paddingHorizontal: 12 },
  run: { paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  stop: { minWidth: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: ink(0.08) },
  notes: { gap: 4, borderLeftWidth: 2, borderColor: C.rail, paddingLeft: 9 },
});
