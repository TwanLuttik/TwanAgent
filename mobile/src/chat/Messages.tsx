import { memo, useMemo, useState } from "react";
import { addToDraft } from "../hooks/useDraft";
import { opening } from "../lib/plain-text";
import { Pressable, StyleSheet, View } from "react-native";
import type { PendingSend } from "../client/types";
import { readCard } from "../lib/cards";
import { clock, count } from "../lib/format";
import type { Tint } from "../lib/tint";
import { haptic } from "../platform/native";
import type { Live, Message, Tool } from "../protocol/types";
import { Breathing, Glyph, Pill, Rise, RoleMark, T } from "../ui/controls";
import { DocScope, Preview } from "../ui/DocLinks";
import { Icon } from "../ui/Icon";
import { Markdown } from "../ui/Markdown";
import { Fold, Turn } from "../ui/Motion";
import { C, ink } from "../ui/theme";
import { ResultCard } from "./Cards";
import { Images } from "./Images";
import { Holdable } from "./MessageMenu";

/** Message text. Very long messages start folded. */
export function Body({ text, light, size }: { text: string; light?: boolean; size?: number }) {
  const head = useMemo(() => opening(text), [text]);
  const [all, setAll] = useState(false);
  if (head === null) return <Markdown text={text} light={light} size={size} />;
  return (
    <View style={{ gap: 6 }}>
      <Markdown text={all ? text : head} light={light} size={size} />
      <Pressable onPress={() => { haptic.tap(); setAll(!all); }} hitSlop={8} accessibilityRole="button" accessibilityState={{ expanded: all }} style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, alignSelf: "flex-start" }}>
        <T style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "600", color: light ? "#fff" : C.accentSoft }}>{all ? "Show less" : "Show full message"}</T>
        <Turn on={all} icon="down" to={180} size={12} color={light ? "#fff" : C.accentSoft} />
      </Pressable>
    </View>
  );
}

const glyph = (t: Tool) => (t.status === "running" ? "active" : t.status === "error" ? "failed" : "done");

export function ToolRow({ tool, full }: { tool: Tool; full?: boolean }) {
  return (
    <View style={s.tool}>
      <Glyph state={glyph(tool)} size={13} />
      <T style={[s.toolText, tool.status === "error" && { color: C.err }, tool.status === "running" && { color: C.soft }]} numberOfLines={full ? 4 : 1}>{tool.label || tool.name}</T>
    </View>
  );
}

export function Tools({ tools, live }: { tools: Tool[]; live?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!tools.length) return null;
  const keep = live ? 3 : 1;
  if (tools.length <= keep)
    return (
      <View style={{ gap: 3 }}>
        {tools.map((t, i) => <ToolRow key={i} tool={t} />)}
      </View>
    );
  const failed = tools.filter((t) => t.status === "error").length;
  const folded = live ? tools.slice(0, -keep) : tools;
  return (
    <Pressable onPress={() => { haptic.tap(); setOpen(!open); }} hitSlop={8} style={{ gap: 3 }} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={open ? "Show fewer steps" : "Show all steps"}>
      <View style={s.tool}>
        <Icon name="terminal" size={13} color={C.muted} />
        <T style={s.toolText} numberOfLines={1}>
          {open ? count(tools.length, "step") : live ? `${tools.length - keep} earlier` : `${count(tools.length, "step")} · ${tools[tools.length - 1].label || tools[tools.length - 1].name}`}
          {failed ? <T style={{ color: C.err, fontSize: 12.5 }}>{`  ${failed} failed`}</T> : null}
        </T>
        <Turn on={open} icon="down" to={180} size={12} color={C.faint} weight={2} />
      </View>
      <Fold open={open} gap={3} style={{ gap: 3 }}>
        {folded.map((t, i) => <ToolRow key={i} tool={t} full />)}
      </Fold>
      {live ? tools.slice(-keep).map((t, i) => <ToolRow key={i} tool={t} full={open} />) : null}
    </Pressable>
  );
}

function SystemRow({ text, at }: { text: string; at: number }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 220;
  if (!long)
    return (
      <Holdable text={text} who="Notice" at={at} style={s.system}>
        <Markdown text={text} size={12.5} />
      </Holdable>
    );
  return (
    <Pressable onPress={() => setOpen(!open)} style={[s.system, { alignSelf: "stretch", maxWidth: "100%", padding: 11, gap: 4 }]} accessibilityRole="button" accessibilityState={{ expanded: open }}>
      {open ? <Markdown text={text} size={13} /> : <T style={{ fontSize: 13, lineHeight: 18, color: C.dim }} numberOfLines={3}><Preview text={text} /></T>}
      <T style={[s.time, { color: C.accentSoft }]}>{open ? "Show less" : "Show more"}</T>
    </Pressable>
  );
}

type Props = { m: Message; tint: Tint; grouped: boolean; role?: string; onSend?: (t: string) => void; suggest?: boolean; onAuthor?: (name: string) => void; flat?: boolean };

export const MessageRow = memo(function MessageRow(p: Props) {
  return <DocScope docs={p.m.docs}><Row {...p} /></DocScope>;
});

function Row({ m, tint, grouped, role, onSend, suggest, onAuthor, flat }: Props) {
  const card = useMemo(() => readCard(m.card), [m.card]);
  const text = m.text.trim();
  if (!text && !card && !m.tools?.length && !m.images?.length) return null;

  if (m.role === "system") return <SystemRow text={text} at={m.at} />;

  if (m.role === "user")
    return (
      <View style={{ alignItems: "flex-end", marginTop: grouped ? 4 : 14, gap: 4 }}>
        {m.images ? <Images images={m.images} right small /> : null}
        {text ? (
          <Holdable text={text} who="You" at={m.at} mine style={[s.bubble, { backgroundColor: tint.bubble }]}>
            <Body text={text} light />
          </Holdable>
        ) : null}
      </View>
    );

  const isMember = m.role === "member" && !flat;
  const body = (
    <View style={{ gap: 8 }}>
      {m.tools ? <Tools tools={m.tools} /> : null}
      {m.images ? <Images images={m.images} small /> : null}
      {text ? <Holdable text={text} who={m.author || "Captain"} at={m.at}><Body text={text} size={isMember ? 14 : 15} /></Holdable> : null}
      {card ? <ResultCard card={card} color={tint.mark} onSend={onSend} from={m.role === "member" ? m.author : ""} /> : null}
      {suggest && m.suggestions && onSend ? (
        <View style={s.chips}>
          {m.suggestions.map((q) => (
            <Pill key={q} label={q} onPress={() => { haptic.light(); onSend(q); }} />
          ))}
        </View>
      ) : null}
    </View>
  );

  if (isMember)
    return (
      <View style={s.member}>
        <Pressable disabled={!onAuthor} onPress={() => onAuthor?.(m.author)} hitSlop={10} accessibilityRole={onAuthor ? "button" : undefined} style={({ pressed }) => [s.byline, pressed && { opacity: 0.6 }]}>
          <RoleMark role={role ?? ""} name={m.author} size={18} />
          <T style={s.author} numberOfLines={1}>{m.author || "Team member"}</T>
          <T style={s.time}>{clock(m.at)}</T>
          <View style={{ flex: 1 }} />
          {onAuthor ? <Icon name="right" size={12} color={C.faint} /> : null}
        </Pressable>
        {body}
      </View>
    );

  return (
    <View style={{ marginTop: grouped ? 8 : 14, gap: 4 }}>
      {!grouped ? (
        <View style={s.byline}>
          <T style={[s.author, { color: tint.mark }]} numberOfLines={1}>{m.author || "Captain"}</T>
          <T style={s.time}>{clock(m.at)}</T>
        </View>
      ) : null}
      {body}
    </View>
  );
}

export function PendingRow({ p, tint, onRetry, onDrop, draft }: { p: PendingSend; tint: Tint; onRetry: () => void; onDrop: () => void; draft?: string }) {
  const failed = p.state === "failed";
  return (
    <Rise once={`send:${p.client_id}`} from={12} style={{ alignItems: "flex-end", marginTop: 10, gap: 5 }}>
      <Holdable text={p.text} who="You" at={p.at} mine style={[s.bubble, { backgroundColor: tint.bubble, opacity: p.state === "sent" ? 1 : 0.6 }]}>
        <Markdown text={p.text} light />
      </Holdable>
      {p.state === "queued" ? <T style={s.time}>Queued for after this turn</T> : null}
      {failed ? (
        <>
          <T style={[s.time, { color: C.err, textAlign: "right" }]} accessibilityLiveRegion="polite">{p.error || "Not sent"}</T>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
            <Pill icon="close" a11y="Discard message" onPress={() => { haptic.tap(); onDrop(); }} />
            {draft ? <Pill label="Edit" icon="pencil" onPress={() => { addToDraft(draft, p.text); onDrop(); }} /> : null}
            <Pill label="Retry" icon="refresh" tone="solid" onPress={() => { haptic.light(); onRetry(); }} />
          </View>
        </>
      ) : null}
    </Rise>
  );
}

export function LiveBlock({ live }: { live: Live }) {
  if (!live.running) return null;
  return (
    <View style={s.live}>
      <View style={s.liveNode}><View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: C.accent }} /></View>
      <View style={s.liveRail} />
      <Breathing style={{ fontSize: 13.5, lineHeight: 20, fontWeight: "600", color: C.accentSoft }} lines={2}>{live.status || "Working"}</Breathing>
      <Tools tools={live.tools} live />
      {live.text.trim() ? <Markdown text={live.text} /> : null}
    </View>
  );
}

const s = StyleSheet.create({
  bubble: { maxWidth: "86%", borderRadius: 18, borderBottomRightRadius: 6, paddingHorizontal: 13, paddingVertical: 8 },
  byline: { flexDirection: "row", alignItems: "center", gap: 7 },
  author: { fontSize: 13, lineHeight: 18, fontWeight: "600", flexShrink: 1 },
  time: { fontSize: 12, lineHeight: 16, color: C.muted, fontVariant: ["tabular-nums"] },
  member: { marginTop: 12, padding: 11, gap: 7, borderRadius: 14, backgroundColor: C.fill },
  system: { marginTop: 14, alignSelf: "center", maxWidth: "92%", paddingHorizontal: 12, paddingVertical: 5, borderRadius: 12, borderWidth: 1, borderColor: C.hair, opacity: 0.85 },
  tool: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 20 },
  toolText: { fontSize: 12.5, lineHeight: 18, color: C.muted, flexShrink: 1 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 7, marginTop: 2 },
  live: { marginTop: 16, paddingLeft: 26, paddingBottom: 4, gap: 7 },
  liveNode: { position: "absolute", left: 0, top: 1, width: 17, height: 17, borderRadius: 9, backgroundColor: "rgba(52,107,241,0.28)", alignItems: "center", justifyContent: "center" },
  liveRail: { position: "absolute", left: 7.75, top: 22, bottom: 0, width: 1.5, borderRadius: 1, backgroundColor: ink(0.14) },
});
