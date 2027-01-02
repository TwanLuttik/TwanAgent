import { memo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle, Polyline } from "react-native-svg";
import { useCopy } from "../hooks/useCopy";
import { findingsRequest, planDone, type CardView, type Point } from "../lib/cards";
import { haptic } from "../platform/native";
import type { Plan } from "../protocol/types";
import { Card, Dot, Glyph, Pill, T } from "../ui/controls";
import { anchorOf, DocPath, Linked, useDocs, useOpenDoc } from "../ui/DocLinks";
import { docsIn } from "../lib/markdown";
import { Icon, type IconName } from "../ui/Icon";
import { alpha, C, ink, mono } from "../ui/theme";

const ICONS: Record<CardView["kind"], IconName> = { stats: "bolt", chart: "chart", findings: "search", files: "file", plan: "plan" };

export function PlanSteps({ plan, onMember }: { plan: Plan; onMember?: (name: string) => void }) {
  return (
    <View style={{ gap: 2 }}>
      {plan.steps.map((st, i) => (
        <Pressable key={i} disabled={!st.member || !onMember} onPress={() => st.member && onMember?.(st.member)} accessibilityRole={st.member && onMember ? "button" : undefined} style={({ pressed }) => [s.step, pressed && { opacity: 0.6 }]}>
          <View style={{ paddingTop: 2 }}><Glyph state={st.status} /></View>
          <T style={[s.stepText, st.status === "done" && { color: C.dim }, st.status === "skipped" && { color: C.faint, textDecorationLine: "line-through" }, st.status === "active" && { color: C.ink, fontWeight: "600" }]}><Linked text={st.text} /></T>
          {st.member ? <T style={[s.meta, onMember ? { color: C.dim } : null]} numberOfLines={1}>{st.member}</T> : null}
        </Pressable>
      ))}
    </View>
  );
}

export function PlanBar({ plan, color }: { plan: Plan; color: string }) {
  return (
    <View style={{ flexDirection: "row", gap: 3 }}>
      {plan.steps.map((st, i) => (
        <View key={i} style={{ flex: 1, height: 3, borderRadius: 2, backgroundColor: st.status === "done" ? color : st.status === "active" ? color : C.rail, opacity: st.status === "active" ? 0.45 : 1 }} />
      ))}
    </View>
  );
}

const fmt = (v: number, unit: string) => {
  const n = Number.isInteger(v) ? v : +v.toFixed(2);
  if (unit === "$" || unit === "€" || unit === "£") return `${unit}${n}`;
  return `${n}${unit ? (/^[%a-z]/i.test(unit) && unit.length <= 3 ? unit : ` ${unit}`) : ""}`;
};

function Chart({ points, kind, unit, color }: { points: Point[]; kind: "bar" | "line"; unit: string; color: string }) {
  const [pick, setPick] = useState(points.length - 1);
  const [w, setW] = useState(0);
  const H = 84;
  const vals = points.map((p) => p.value);
  const lo = kind === "bar" ? Math.min(0, ...vals) : Math.min(...vals);
  const hi = Math.max(...vals);
  const y = (v: number) => (hi === lo ? 0.5 : (v - lo) / (hi - lo));
  const at = Math.min(pick, points.length - 1);
  const choose = (i: number) => {
    haptic.tap();
    setPick(i);
  };
  const px = (i: number) => 6 + (i / (points.length - 1)) * (w - 12);
  const py = (v: number) => 6 + (1 - y(v)) * (H - 12);
  return (
    <View style={{ gap: 6 }}>
      <T style={{ fontSize: 13, color: C.dim }}>
        <T style={{ fontWeight: "700", fontSize: 16 }}>{fmt(points[at].value, unit)}</T>  {points[at].label}
      </T>
      <View style={{ height: H }} onLayout={(e) => setW(e.nativeEvent.layout.width)}>
        {kind === "bar" ? (
          <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-end", gap: points.length > 20 ? 1 : 4 }}>
            {points.map((p, i) => (
              <Pressable key={i} onPress={() => choose(i)} accessibilityLabel={`${p.label}: ${fmt(p.value, unit)}`} style={{ flex: 1, height: H, justifyContent: "flex-end", alignItems: "center" }}>
                <View style={{ width: "80%", maxWidth: 28, height: Math.max(3, y(p.value) * H), borderRadius: 4, backgroundColor: color, opacity: i === at ? 1 : 0.4 }} />
              </Pressable>
            ))}
          </View>
        ) : w ? (
          <Pressable onPress={(e) => choose(Math.max(0, Math.min(points.length - 1, Math.round(((e.nativeEvent.locationX - 6) / (w - 12)) * (points.length - 1)))))}>
            <Svg width={w} height={H} pointerEvents="none">
              <Polyline points={points.map((p, i) => `${px(i)},${py(p.value)}`).join(" ")} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
              <Circle cx={px(at)} cy={py(points[at].value)} r={4.5} fill={color} stroke={C.canvas} strokeWidth={2} />
            </Svg>
          </Pressable>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <T style={s.meta}>{points[0].label}</T>
        <T style={s.meta}>{points[points.length - 1].label}</T>
      </View>
    </View>
  );
}

const SEV: Record<string, string> = { high: C.err, medium: C.warn, low: C.accentSoft, info: C.muted };

function Findings({ card, onSend: post, from }: { card: Extract<CardView, { kind: "findings" }>; onSend?: (t: string) => void; from: string }) {
  const docs = useDocs();
  const openDoc = useOpenDoc();
  const [picked, setPicked] = useState<number[]>([]);
  const [all, setAll] = useState(false);
  const [now, setSent] = useState<string[] | null>(null);
  const [again, setAgain] = useState(false);
  const sent = now ?? (!again && card.picked.length ? card.picked : null);
  // The captain already went on with these.
  const onSend = card.after === "taken" ? undefined : post;
  const single = card.findings.length === 1;
  const choosing = !!onSend && !sent && !single;
  const shown = all || card.findings.length <= 5 ? card.findings : card.findings.slice(0, 4);
  const submit = (which: number[]) => {
    if (!onSend || !which.length) return;
    haptic.light();
    const chosen = card.findings.filter((_, i) => which.includes(i));
    onSend(findingsRequest(card, chosen, from));
    setSent(chosen.map((f) => f.title));
    setAgain(false);
    setPicked([]);
  };
  return (
    <View style={{ gap: 4 }}>
      {shown.map((f, i) => {
        const on = picked.includes(i);
        const done = !!sent?.includes(f.title);
        const doc = f.path ? docs?.get(f.path) : undefined;
        return (
          <Pressable
            key={i}
            disabled={!choosing}
            accessibilityRole={choosing ? "checkbox" : undefined}
            accessibilityState={choosing ? { checked: on } : undefined}
            // Keeps the path reachable for screen readers.
            accessibilityActions={doc ? [{ name: "open", label: `Open ${doc.name}` }] : undefined}
            onAccessibilityAction={doc ? () => openDoc?.(doc) : undefined}
            onPress={() => {
              haptic.tap();
              setPicked((p) => (on ? p.filter((x) => x !== i) : [...p, i]));
            }}
            style={[s.row, on && { backgroundColor: ink(0.08) }]}
          >
            <View style={{ paddingTop: done ? 3 : 6, width: 12, alignItems: "center" }}>{done ? <Icon name="check" size={13} color={C.ok} weight={2.6} /> : <Dot color={SEV[f.severity] ?? C.muted} />}</View>
            <View style={{ flex: 1 }}>
              <T style={s.rowTitle}><Linked text={f.title} /></T>
              {f.detail ? <T style={s.detail}><Linked text={f.detail} strip /></T> : null}
              {/* Its own press target, so opening the file leaves the finding as it was. */}
              {doc ? <DocPath doc={doc} path={f.path} size={11.5} style={{ marginTop: 5 }} /> : f.path ? <T style={[s.detail, { fontFamily: mono, fontSize: 11.5 }]} numberOfLines={1}>{f.path}</T> : null}
            </View>
            {choosing ? <View style={[s.box, on && { backgroundColor: C.ink, borderColor: C.ink }]}>{on ? <Icon name="check" size={12} color={C.canvas} weight={3} /> : null}</View> : null}
          </Pressable>
        );
      })}
      {shown.length < card.findings.length ? (
        <Pressable onPress={() => setAll(true)} hitSlop={8} accessibilityRole="button" style={{ alignSelf: "flex-start", paddingVertical: 8 }}>
          <T style={[s.detail, { color: C.dim, fontWeight: "600" }]}>Show {card.findings.length - shown.length} more</T>
        </Pressable>
      ) : null}
      {sent ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
          <T style={[s.detail, { flex: 1 }]}>Asked to {card.action.toLowerCase()} {single ? "this" : sent.length === 1 ? "1 item" : `${sent.length} items`}</T>
          {onSend ? (
            <Pressable hitSlop={8} onPress={() => { setSent(null); setAgain(true); }}>
              <T style={[s.detail, { color: C.dim, fontWeight: "600" }]}>Choose again</T>
            </Pressable>
          ) : null}
        </View>
      ) : onSend ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
          {single ? <Pill tone="solid" label={card.action} onPress={() => submit([0])} /> : (
            <>
              <Pill tone="solid" disabled={!picked.length} label={picked.length ? `${card.action} ${picked.length} selected` : `${card.action} selected`} onPress={() => submit(picked)} />
              {picked.length < card.findings.length ? <Pill label="Select all" onPress={() => { setAll(true); setPicked(card.findings.map((_, i) => i)); }} /> : <Pill label="Clear" onPress={() => setPicked([])} />}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export const ResultCard = memo(function ResultCard({ card, color, onSend, from = "", nested }: { card: CardView; color: string; onSend?: (t: string) => void; from?: string; nested?: boolean }) {
  const copy = useCopy();
  const docs = useDocs();
  const openDoc = useOpenDoc();
  return (
    <Card style={[{ gap: 10, borderColor: C.hair }, nested && { backgroundColor: "rgba(0,0,0,0.25)", borderRadius: 11, padding: 10 }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <Icon name={ICONS[card.kind]} size={14} color={color} />
        <T style={{ flex: 1, fontSize: 13.5, lineHeight: 18, fontWeight: "600" }} numberOfLines={2}>{card.kind === "plan" ? <Linked text={card.title} /> : card.title}</T>
        {card.kind === "plan" ? <T style={s.meta}>{planDone(card.plan)}/{card.plan.steps.length}</T> : null}
      </View>
      {card.kind === "stats" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: 10 }}>
          {card.stats.map((st, i) => (
            <View key={i} style={{ width: card.stats.length === 4 || card.stats.length === 2 ? "50%" : card.stats.length === 1 ? "100%" : "33.3%", paddingRight: 6 }}>
              <T style={{ fontSize: 18, lineHeight: 23, fontWeight: "700", fontVariant: ["tabular-nums"] }} numberOfLines={1} adjustsFontSizeToFit>{st.value}</T>
              <T style={s.detail} numberOfLines={2}>{st.label}</T>
              {st.change ? <T style={[s.detail, { fontWeight: "600", color: st.tone === "good" ? C.ok : st.tone === "bad" ? C.err : C.dim }]} numberOfLines={1}>{st.change}</T> : null}
            </View>
          ))}
        </View>
      ) : card.kind === "chart" ? (
        <Chart points={card.points} kind={card.chart} unit={card.unit} color={color} />
      ) : card.kind === "findings" ? (
        <Findings card={card} onSend={onSend} from={from} />
      ) : card.kind === "files" ? (
        <View>
          {card.files.map((f, i) => {
            const cut = f.path.lastIndexOf("/");
            const doc = openDoc ? docs?.get(f.path) : undefined;
            if (doc) {
              // The row opens its own file; a note naming another one keeps that link.
              const other = docsIn(f.note, docs).some((d) => d.id !== doc.id);
              return (
                <Pressable
                  key={i}
                  style={({ pressed }) => [s.row, { alignItems: "center" }, pressed && { backgroundColor: ink(0.08) }]}
                  accessibilityRole="link"
                  accessibilityHint="Opens the file. Hold to copy its path"
                  onPress={() => openDoc?.(doc, anchorOf(doc.ref))}
                  onLongPress={() => copy(f.path, "Path copied")}
                >
                  <View style={s.docMark}><Icon name="doc" size={15} color={C.accentSoft} /></View>
                  <View style={{ flex: 1 }}>
                    <T style={s.rowTitle} numberOfLines={1}>{f.path.slice(cut + 1)}</T>
                    {cut > 0 ? <T style={[s.detail, { fontFamily: mono, fontSize: 11.5 }]} numberOfLines={1} ellipsizeMode="head">{f.path.slice(0, cut)}</T> : null}
                    {f.note ? <T style={[s.detail, { color: C.dim }]}>{other ? <Linked text={f.note} /> : f.note}</T> : null}
                  </View>
                  <Icon name="right" size={14} color={C.accentSoft} weight={2.3} />
                </Pressable>
              );
            }
            return (
              <Pressable
                key={i}
                style={({ pressed }) => [s.row, pressed && { backgroundColor: ink(0.08) }]}
                accessibilityRole="button"
                accessibilityHint="Copies the path"
                onPress={() => copy(f.path, "Path copied")}
              >
                <View style={{ paddingTop: 2 }}><Icon name="file" size={15} color={C.muted} /></View>
                <View style={{ flex: 1 }}>
                  <T style={s.rowTitle} numberOfLines={1}>{f.path.slice(cut + 1)}</T>
                  {cut > 0 ? <T style={[s.detail, { fontFamily: mono, fontSize: 11.5 }]} numberOfLines={1} ellipsizeMode="head">{f.path.slice(0, cut)}</T> : null}
                  {f.note ? <T style={[s.detail, { color: C.dim }]}><Linked text={f.note} /></T> : null}
                </View>
                <Icon name="copy" size={14} color={C.faint} />
              </Pressable>
            );
          })}
        </View>
      ) : (
        <>
          <PlanBar plan={card.plan} color={color} />
          <PlanSteps plan={card.plan} />
        </>
      )}
      {card.note ? <T style={[s.detail, { color: C.dim }]}><Linked text={card.note} /></T> : null}
    </Card>
  );
});

const s = StyleSheet.create({
  step: { flexDirection: "row", gap: 9, paddingVertical: 5, alignItems: "flex-start" },
  stepText: { flex: 1, fontSize: 14, lineHeight: 20, color: C.soft },
  meta: { fontSize: 12, lineHeight: 20, color: C.muted, maxWidth: 130, fontVariant: ["tabular-nums"] },
  detail: { fontSize: 12.5, lineHeight: 17, color: C.muted },
  row: { flexDirection: "row", gap: 9, paddingVertical: 8, minHeight: 40, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 9, alignItems: "flex-start" },
  docMark: { width: 30, height: 30, borderRadius: 8, backgroundColor: alpha(C.accent, 0.16), alignItems: "center", justifyContent: "center" },
  rowTitle: { fontSize: 14, lineHeight: 19, fontWeight: "500" },
  box: { width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, borderColor: C.faint, alignItems: "center", justifyContent: "center", marginTop: 1 },
});
