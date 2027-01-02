import { memo, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { readCard } from "../lib/cards";
import { CHILD_WORD, childState, MACRO_WORD, readRequest, reportLead, shortSpan, type Request } from "../lib/feed";
import { capital, clock, count, dayLabel } from "../lib/format";
import { docsIn, plain, rawSpans } from "../lib/markdown";
import { haptic } from "../platform/native";
import type { FeedItem, Live, Message } from "../protocol/types";
import { Avatar } from "../ui/Avatar";
import { Breathing, Glyph, Pill, Rise, T, type GlyphState } from "../ui/controls";
import { DocChips, DocPath, DocScope, Linked, Preview, useDocs } from "../ui/DocLinks";
import { Icon, type IconName } from "../ui/Icon";
import { Markdown } from "../ui/Markdown";
import { Fold } from "../ui/Motion";
import { C, ink, mono } from "../ui/theme";
import { bits, Chevron, Chip, Face, Panel, useActions, useFeedNow, useFold, useLatch } from "./Bits";
import { ResultCard } from "./Cards";
import { Images } from "./Images";
import { Holdable } from "./MessageMenu";
import { Body, ToolRow } from "./Messages";
import { ApprovalCard, ChoiceCard } from "./Prompts";
import { PlanCard, TeamCard } from "./TeamCard";

type Of<K extends FeedItem["kind"]> = Extract<FeedItem, { kind: K }>;

export function Mark({ at }: { at: number }) {
  return (
    <T style={s.mark}>
      <T style={{ fontSize: 12, fontWeight: "600", color: C.dim }}>{dayLabel(at)}</T>  {clock(at)}
    </T>
  );
}

function RequestCard({ r }: { r: Request }) {
  const [all, toggle] = useFold();
  const docs = useDocs();
  const folds = r.items.length > 4;
  return (
    <Panel style={{ maxWidth: "90%", minWidth: 220 }}>
      <View style={[bits.row, { padding: 11, gap: 10 }]}>
        <View style={s.badge}><Icon name="check" size={14} weight={2.4} /></View>
        <View style={{ flexShrink: 1 }}>
          <T style={bits.title}>{capital(r.action)} {count(r.items.length, "item")}</T>
          <T style={bits.meta} numberOfLines={1}>{[r.source, r.from].filter(Boolean).join(" · ")}</T>
        </View>
      </View>
      {(folds && !all ? r.items.slice(0, 3) : r.items).map((it, i) => (
        <View key={i} style={s.reqRow}>
          <T style={{ fontSize: 13.5, lineHeight: 19, color: C.soft }}><Linked text={it.title} /></T>
          {it.path && docs?.get(it.path) ? <DocPath doc={docs.get(it.path)!} path={it.path} size={11.5} style={{ marginTop: 4 }} /> : it.path ? <T style={{ fontFamily: mono, fontSize: 11.5, lineHeight: 16, color: C.muted }} numberOfLines={1}>{it.path}</T> : null}
        </View>
      ))}
      {folds ? <View style={{ paddingHorizontal: 6, paddingBottom: 4, alignItems: "flex-start" }}><Chip fold={all} label={all ? "Show less" : `Show ${r.items.length - 3} more`} onPress={toggle} /></View> : null}
    </Panel>
  );
}

function Post({ m, prev, next }: { m: Message; prev: boolean; next: boolean }) {
  const { tint, captain, find, openCaptain } = useActions();
  const f = m.feed!;
  const mine = f.kind === "user";
  const quote = f.kind === "user" ? f.quote : undefined;
  const req = useMemo(() => (mine ? readRequest(m.text) : null), [mine, m.text]);
  const other = f.kind === "handoff" ? find(f.id, m.author) : undefined;
  const side = mine ? { borderTopRightRadius: prev ? 6 : 18, borderBottomRightRadius: next ? 6 : 18 } : { borderTopLeftRadius: prev ? 6 : 18, borderBottomLeftRadius: next ? 6 : 18 };
  return (
    <View style={{ alignItems: mine ? "flex-end" : "flex-start", marginTop: prev ? 4 : 14, gap: 4 }}>
      {f.kind === "handoff" ? (
        <Pressable disabled={!other} onPress={() => other && openCaptain(other)} hitSlop={10} accessibilityRole={other ? "button" : undefined} style={[bits.row, { gap: 6, paddingHorizontal: 4 }]}>
          <Face who={other} name={m.author} size={18} />
          <T style={{ fontSize: 13, lineHeight: 18, fontWeight: "600", color: C.soft, flexShrink: 1 }} numberOfLines={1}>{m.author}</T>
          <T style={bits.meta}>{f.id ? "handed this over" : "reported back"}</T>
          {other ? <Icon name="right" size={11} color={C.faint} /> : null}
        </Pressable>
      ) : null}
      {m.images ? <Images images={m.images} right={mine} small /> : null}
      {req ? <RequestCard r={req} /> : m.text || quote ? (
        <Holdable text={m.text} who={mine ? "You" : m.author || captain} at={m.at} mine={mine} style={[s.bubble, side, { backgroundColor: mine ? tint.bubble : C.bubble, maxWidth: mine ? "86%" : "92%" }]}>
          {quote ? (
            <View style={s.quote}>
              <T style={{ fontSize: 12.5, lineHeight: 17, fontWeight: "600", color: "#fff" }}>{quote.who}</T>
              <T style={{ fontSize: 12.5, lineHeight: 17, color: "rgba(255,255,255,0.85)" }} numberOfLines={2}><Linked text={quote.text} light /></T>
            </View>
          ) : null}
          {m.text ? <Body text={m.text} light={mine} /> : null}
        </Holdable>
      ) : null}
    </View>
  );
}

function Question({ m, f }: { m: Message; f: Of<"captain"> }) {
  const { tint } = useActions();
  const { choice } = useFeedNow();
  const ask = f.ask!;
  if (choice?.id === ask.id) return <ChoiceCard key={choice.id} c={choice} />;
  return (
    <Panel style={{ padding: 12, gap: 9 }}>
      <Holdable text={m.text} who={m.author} at={m.at}><Markdown text={m.text} /></Holdable>
      {ask.picked.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {ask.picked.map((p) => (
            <View key={p} style={[s.picked, { backgroundColor: tint.bubble }]}>
              <Icon name="check" size={12} color="#fff" weight={2.6} />
              <T style={{ fontSize: 13, lineHeight: 18, fontWeight: "500", color: "#fff", flexShrink: 1 }}>{p}</T>
            </View>
          ))}
        </View>
      ) : ask.open ? null : <T style={bits.meta}>{ask.answered ? "You answered below" : "Not answered"}</T>}
    </Panel>
  );
}

function Failed({ m, f }: { m: Message; f: Of<"captain"> }) {
  const { send } = useActions();
  const { busy } = useFeedNow();
  const [sent, latch] = useLatch(8000);
  return (
    <Panel tone={C.err} style={{ padding: 12, gap: 10 }}>
      <View style={{ flexDirection: "row", gap: 9 }}>
        <View style={{ paddingTop: 2 }}><Icon name="alert" size={15} color={C.err} /></View>
        <Holdable text={m.text} who={m.author} at={m.at} style={{ flex: 1 }}><T style={{ fontSize: 14, lineHeight: 20, color: C.soft }}><Linked text={m.text} /></T></Holdable>
      </View>
      {f.retry && send && !busy ? <View style={{ alignItems: "flex-start" }}><Pill icon="refresh" label="Try again" disabled={sent} onPress={() => { latch(); haptic.light(); send(f.retry!); }} /></View> : null}
    </Panel>
  );
}

function StepsBody({ m, f }: { m: Message; f: Of<"steps"> }) {
  const tools = m.tools ?? [];
  const notes = (at: (n: number) => boolean) => f.notes.filter((n) => at(n.at)).map((n, i) => <View key={`n${n.at}.${i}`} style={{ opacity: 0.8, paddingVertical: 2 }}><Markdown text={n.text} size={13} /></View>);
  return (
    <View style={s.stepsBody}>
      {f.count > tools.length ? <T style={bits.meta}>{count(f.count - tools.length, "earlier step")}</T> : null}
      {tools.map((t, i) => (
        <View key={i} style={{ gap: 5 }}>
          {notes((n) => n === i)}
          <ToolRow tool={t} full />
        </View>
      ))}
      {notes((n) => n >= tools.length)}
    </View>
  );
}

function StepsRow({ m, f }: { m: Message; f: Of<"steps"> }) {
  const [open, toggle] = useFold();
  return (
    <View style={{ marginTop: 10, gap: 6 }}>
      <Pressable onPress={toggle} hitSlop={8} accessibilityRole="button" accessibilityState={{ expanded: open }} style={({ pressed }) => [bits.row, { gap: 6, alignSelf: "flex-start", maxWidth: "100%", minHeight: 28 }, pressed && { opacity: 0.6 }]}>
        <Chevron open={open} />
        <T style={[bits.line, { flexShrink: 1 }]} numberOfLines={open ? 3 : 1}><Linked text={m.text} /></T>
      </Pressable>
      <Fold open={open} gap={6}><StepsBody m={m} f={f} /></Fold>
      {m.images ? <Images images={m.images} /> : null}
    </View>
  );
}

function Detail({ text }: { text: string }) {
  const docs = useDocs();
  // iOS drops taps on links inside selectable text.
  const linked = useMemo(() => !!docs && rawSpans(text, docs).some((x) => x.doc), [docs, text]);
  return <T selectable={!linked} style={[bits.line, { color: C.dim }]}><Linked text={text} /></T>;
}

function Note({ m, f }: { m: Message; f: Of<"note"> }) {
  const [open, toggle] = useFold();
  return (
    <View style={{ marginTop: 16 }}>
      <Pressable disabled={!f.detail} onPress={toggle} hitSlop={6} accessibilityRole={f.detail ? "button" : undefined} style={[bits.row, { gap: 6, maxWidth: "94%", alignSelf: "center" }]}>
        <Icon name="clock" size={12} color={C.muted} />
        <T style={[bits.line, { fontSize: 12.5, flexShrink: 1, textAlign: "center" }]}><Linked text={m.text} /></T>
        {f.detail ? <Chevron open={open} size={11} /> : null}
      </Pressable>
      <Fold open={open && !!f.detail} style={{ paddingTop: 6 }}><View style={bits.drawer}><Detail text={f.detail} /></View></Fold>
    </View>
  );
}

const EVENT: Record<string, IconName> = { memory: "bookmark", forgot: "bookmark", job: "flag", routine: "refresh", follow_up: "clock", unscheduled: "clock", handoff: "forward" };

function Event({ f }: { f: Of<"event"> }) {
  const { find, openCaptain } = useActions();
  const [open, toggle] = useFold();
  const subject = f.type === "job" ? plain(f.subject) : f.subject;
  const docs = useDocs();
  const more = !!f.detail || subject.length > (docs ? 20 : 40);
  const other = f.type === "handoff" ? find("", f.subject) : undefined;
  return (
    <View style={{ marginTop: 8, gap: 4 }}>
      <View style={bits.row}>
        <Pressable disabled={!more} onPress={toggle} style={[bits.row, { flex: 1, minHeight: 30, alignItems: "flex-start" }]}>
          <View style={s.eventIcon}><Icon name={EVENT[f.type] ?? "bolt"} size={12} color={C.dim} /></View>
          <T style={[bits.line, { flex: 1, paddingTop: 3 }]} numberOfLines={open ? undefined : 1}>
            {[f.label, f.trigger].filter(Boolean).join(" · ")}{f.trigger ? " ·" : ""}
            {subject ? <T style={[bits.line, { color: C.soft }]}>  {f.type === "job" ? <Preview text={f.subject} /> : <Linked text={subject} />}</T> : null}
          </T>
        </Pressable>
        {other ? <Chip label="Open" onPress={() => openCaptain(other)} /> : null}
      </View>
      <Fold open={open && !!f.detail} gap={4} style={{ paddingLeft: 32 }}><Detail text={f.detail} /></Fold>
    </View>
  );
}

function DataCard({ m }: { m: Message }) {
  const { tint, send } = useActions();
  const card = useMemo(() => readCard(m.card), [m.card]);
  return card ? <View style={s.block}><ResultCard card={card} color={tint.mark} onSend={send} /></View> : null;
}

function Folded({ text, label, who, at }: { text: string; label: string; who: string; at: number }) {
  const docs = useDocs();
  const { lead, more, marked } = useMemo(() => reportLead(text, docs), [text, docs]);
  const [open, toggle] = useFold();
  return (
    <View>
      <Holdable text={text} who={who} at={at}><Markdown text={open ? text : lead} marked={!open && marked} size={14} /></Holdable>
      {more ? <View style={bits.chips}><Chip fold={open} label={open ? "Show less" : label} onPress={toggle} /></View> : null}
    </View>
  );
}

const CHILD_GLYPH: Record<string, GlyphState> = { starting: "active", working: "active", needs_you: "waiting", waiting: "todo", paused: "stopped", done: "done", closed: "stopped", deleted: "skipped" };

function Child({ m, f }: { m: Message; f: Of<"child"> }) {
  const { find, openCaptain } = useActions();
  const who = f.id ? find(f.id, "") : undefined;
  const state = childState(f, who?.captain);
  const name = who?.captain.name || m.author;
  const open = who ? () => openCaptain(who) : undefined;
  const faded = state === "closed" || state === "deleted";
  const docs = useDocs();
  // The task is cut to two lines, or gives way to the summary. Files it alone shows stay in reach.
  const hidden = useMemo(() => {
    if (!docs || !f.task || (!f.summary && f.task.length <= 70)) return [];
    const shown = new Set(docsIn(f.summary, docs).map((d) => d.id));
    return docsIn(f.task, docs).filter((d) => !shown.has(d.id));
  }, [docs, f.task, f.summary]);
  return (
    <Panel tone={state === "needs_you" ? C.warn : undefined} style={s.pad}>
      <Pressable disabled={!open} onPress={open} accessibilityRole="button" accessibilityLabel={`Open ${name}`} style={({ pressed }) => [bits.row, { minHeight: 36 }, pressed && { opacity: 0.6 }]}>
        <View style={faded && { opacity: 0.5 }}><Face who={who} name={name} size={24} moving={state === "working"} /></View>
        <View style={{ flex: 1 }}>
          <T style={[bits.title, faded && { color: C.dim }]} numberOfLines={1}>{name}</T>
          <T style={bits.meta}>{who?.captain.members_active ? `${count(who.captain.members_active, "member")} working` : "Child captain"}</T>
        </View>
        {state === "working" ? <Breathing style={bits.meta}>{CHILD_WORD[state]}</Breathing> : <T style={[bits.meta, state === "needs_you" && { color: C.warn, fontWeight: "600" }]}>{CHILD_WORD[state]}</T>}
        <Glyph state={CHILD_GLYPH[state]} size={15} />
        {open ? <Icon name="right" size={13} color={C.faint} /> : null}
      </Pressable>
      {f.summary ? <Folded text={f.summary} label="Full summary" who={name} at={m.at} /> : f.task ? <T style={bits.line} numberOfLines={2} onPress={open}><Preview text={f.task.slice(0, 600)} /></T> : null}
      <DocChips docs={hidden} />
      {state === "needs_you" && open ? <View style={{ alignItems: "flex-start" }}><Pill tone="solid" label="Open to answer" onPress={open} /></View> : null}
    </Panel>
  );
}

function Brief({ m, f }: { m: Message; f: Of<"brief"> }) {
  const { find, openCaptain } = useActions();
  const who = f.id ? find(f.id, "") : undefined;
  const name = who?.captain.name || m.author;
  const [open, toggle] = useFold();
  const long = m.text.length > 420 || m.text.split("\n").length > 7;
  return (
    <Panel style={s.pad}>
      <Pressable disabled={!who} onPress={() => who && openCaptain(who)} hitSlop={10} accessibilityRole={who ? "button" : undefined} style={bits.row}>
        <Face who={who} name={name} />
        <T style={[bits.line, { flexShrink: 1 }]} numberOfLines={1}>Started by <T style={[bits.line, { color: C.ink, fontWeight: "600" }]}>{name}</T></T>
        {who ? <Icon name="right" size={11} color={C.faint} /> : null}
      </Pressable>
      {m.text ? <Holdable text={m.text} who={name} at={m.at}>{long && !open ? <T style={[bits.line, { fontSize: 14, lineHeight: 20, color: C.soft }]} numberOfLines={5}><Preview text={m.text.slice(0, 900)} /></T> : <Markdown text={m.text} size={14} />}</Holdable> : null}
      {long ? <View style={bits.chips}><Chip fold={open} label={open ? "Show less" : "Show full brief"} onPress={toggle} /></View> : null}
    </Panel>
  );
}

const MACRO_GLYPH: Record<string, GlyphState> = { waiting: "waiting", running: "active", done: "done", created: "done", failed: "failed", stopped: "stopped", interrupted: "stopped", declined: "skipped", dismissed: "skipped", skipped: "skipped" };

function Macro({ f }: { f: Of<"macro"> }) {
  const { approvals } = useFeedNow();
  const ask = f.approval_id ? approvals.find((a) => a.id === f.approval_id) : undefined;
  const bad = f.status === "failed" || f.status === "interrupted";
  const [open, toggle] = useFold(f.status === "running" || bad || f.status === "pending");
  const done = f.steps.filter((x) => x.status === "done" || x.status === "skipped").length;
  const proposal = f.what === "proposal";
  const took = f.started_at && f.ended_at ? f.ended_at - f.started_at : 0;
  return (
    <Panel tone={ask ? C.warn : undefined} style={s.pad}>
      <Pressable disabled={!f.steps.length} onPress={toggle} accessibilityState={{ expanded: open }} style={[bits.row, { minHeight: 28 }]}>
        <View style={[s.eventIcon, { width: 24, height: 24, borderRadius: 7 }]}><Icon name="bolt" size={13} color={C.accentSoft} /></View>
        <View style={{ flex: 1 }}>
          <T style={bits.title} numberOfLines={1}>{f.name}</T>
          <T style={bits.meta}>{proposal ? "Proposed macro" : ["Macro", f.steps.length ? `${done}/${f.steps.length} steps` : "", took >= 1000 ? shortSpan(took) : ""].filter(Boolean).join(" · ")}</T>
        </View>
        <T style={[bits.meta, bad && { color: C.err }, f.status === "waiting" && { color: C.warn }]}>{MACRO_WORD[f.status] ?? ""}</T>
        {f.status ? <Glyph state={MACRO_GLYPH[f.status] ?? "todo"} size={15} /> : null}
        {f.steps.length ? <Chevron open={open} /> : null}
      </Pressable>
      {f.description ? <T style={[bits.line, { color: C.soft }]}><Linked text={f.description} /></T> : null}
      {f.reason ? <T style={bits.line}><Linked text={f.reason} /></T> : null}
      {ask ? <ApprovalCard a={ask} inline /> : null}
      <Fold open={open && f.steps.length > 0} gap={8} style={{ gap: 5 }}>
          {f.steps.map((x, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 9 }}>
              <View style={{ paddingTop: 3 }}><Glyph state={MACRO_GLYPH[x.status] ?? "todo"} size={13} /></View>
              <View style={{ flex: 1 }}>
                <T style={[bits.line, { color: x.status === "pending" && !proposal ? C.muted : C.soft }]}>{x.title}</T>
                {x.error ? <T style={[bits.meta, { color: C.err }]}>{x.error}</T> : null}
              </View>
              {x.ms >= 1000 ? <T style={[bits.meta, { lineHeight: 18 }]}>{shortSpan(x.ms)}</T> : null}
            </View>
          ))}
      </Fold>
      {f.error && !f.steps.some((x) => x.error) ? <T style={[bits.line, { color: C.err }]}>{f.error}</T> : null}
      {proposal && f.status === "pending" ? <T style={bits.meta}>Review and create it in TwanAgent on your desktop.</T> : null}
    </Panel>
  );
}

type RowProps = { m: Message; prev: boolean; next: boolean };

export const FeedRow = memo(function FeedRow(p: RowProps) {
  return <DocScope docs={p.m.docs}><Row {...p} /></DocScope>;
});

function Row({ m, prev, next }: RowProps) {
  const f = m.feed!;
  switch (f.kind) {
    case "user":
    case "handoff":
      return <Post m={m} prev={prev} next={next} />;
    case "captain":
      if (f.ask) return <View style={s.block}><Question m={m} f={f} /></View>;
      if (f.failed) return <View style={s.block}><Failed m={m} f={f} /></View>;
      return <Post m={m} prev={prev} next={next} />;
    case "note":
      return <Note m={m} f={f} />;
    case "steps":
      return <StepsRow m={m} f={f} />;
    case "event":
      return <Event f={f} />;
    case "card":
      return <DataCard m={m} />;
    case "plan":
      return <View style={s.block}><PlanCard f={f} /></View>;
    case "team":
      return <View style={s.block}><TeamCard runs={f.runs} /></View>;
    case "child":
      return <View style={s.block}><Child m={m} f={f} /></View>;
    case "brief":
      return <View style={s.block}><Brief m={m} f={f} /></View>;
    case "macro":
      return <View style={s.block}><Macro f={f} /></View>;
  }
}

/** What the captain is doing. A reply shows once it is saved, as on the desktop. */
export function Working({ live, steps, seed }: { live: Live; steps: Message | null; seed: number }) {
  const { tint, captain } = useActions();
  const [open, toggle] = useFold();
  const f = steps?.feed?.kind === "steps" ? steps.feed : null;
  return (
    <Rise style={{ marginTop: 14, gap: 6 }}>
      <Pressable disabled={!f} onPress={toggle} accessibilityLiveRegion="polite" accessibilityState={f ? { expanded: open } : undefined} hitSlop={8} style={[bits.row, { gap: 10, minHeight: 30 }]}>
        <Avatar tint={tint} seed={seed} size={26} moving />
        <Breathing style={{ fontSize: 13.5, lineHeight: 19, color: C.soft, flexShrink: 1 }} lines={1}>{live.activity || live.status || `${captain} is thinking`}</Breathing>
        {f?.count ? <T style={bits.meta}>{count(f.count, "step")}</T> : null}
        {f ? <Chevron open={open} size={12} /> : null}
      </Pressable>
      <Fold open={open && !!steps && !!f} gap={6}>{steps && f ? <DocScope docs={steps.docs}><StepsBody m={steps} f={f} /></DocScope> : null}</Fold>
      {steps?.images ? <Images images={steps.images} /> : null}
    </Rise>
  );
}

export function Replies({ replies }: { replies: string[] }) {
  const { send } = useActions();
  const [sent, latch] = useLatch();
  if (!send || !replies.length || sent) return null;
  return (
    <Rise delay={120} style={{ flexDirection: "row", flexWrap: "wrap", gap: 7, marginTop: 10 }}>
      {replies.map((r) => <Pill key={r} icon="reply" label={r} onPress={() => { haptic.light(); latch(); send(r); }} />)}
    </Rise>
  );
}

const s = StyleSheet.create({
  block: { marginTop: 14 },
  pad: { paddingHorizontal: 12, paddingVertical: 10, gap: 8 },
  mark: { textAlign: "center", fontSize: 12, lineHeight: 16, color: C.muted, marginTop: 24 },
  bubble: { borderRadius: 18, paddingHorizontal: 13, paddingVertical: 8 },
  quote: { marginVertical: 3, marginBottom: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, borderLeftWidth: 2, borderColor: "rgba(255,255,255,0.6)", backgroundColor: "rgba(0,0,0,0.15)" },
  picked: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, paddingVertical: 5, borderRadius: 99, maxWidth: "100%" },
  stepsBody: { marginLeft: 6, paddingLeft: 14, paddingVertical: 3, borderLeftWidth: 1.5, borderColor: ink(0.12), gap: 5 },
  eventIcon: { width: 24, height: 24, borderRadius: 12, backgroundColor: ink(0.07), alignItems: "center", justifyContent: "center" },
  badge: { width: 28, height: 28, borderRadius: 8, backgroundColor: ink(0.12), alignItems: "center", justifyContent: "center" },
  reqRow: { marginHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderColor: C.hair },
});
