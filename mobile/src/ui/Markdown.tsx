import { createContext, memo, useContext, useEffect, useMemo, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type TextStyle } from "react-native";
import { useCopy } from "../hooks/useCopy";
import { parseMarkdown, type Align, type Block, type Meta, type Span } from "../lib/markdown";
import { columns } from "../lib/reading";
import { haptic } from "../platform/native";
import { T } from "./controls";
import { anchorOf, DocSpan, HoldContext, Marked, useDocs, useOpenDoc } from "./DocLinks";
import { Icon, type IconName } from "./Icon";
import { Turn } from "./Motion";
import { alpha, C, ink, mono } from "./theme";

export { HoldContext };

const webLink = (href: string | undefined) => (href && /^(https?:|mailto:)/i.test(href) ? href : undefined);
const visit = (link: string) => void Linking.openURL(link).catch(() => {});

function Spans({ spans, light, size }: { spans: Span[]; light?: boolean; size: number }) {
  const hold = useContext(HoldContext);
  return spans.map((sp, i) => {
    if (sp.doc)
      return (
        <DocSpan key={i} doc={sp.doc} light={light} code={sp.code} style={[sp.b && { fontWeight: "700" }, sp.i && { fontStyle: "italic" }, sp.code && { fontFamily: mono, fontSize: size - 2 }]}>
          {sp.text}
        </DocSpan>
      );
    const link = webLink(sp.href);
    return (
      <Text
        key={i}
        onPress={link ? () => visit(link) : undefined}
        onLongPress={link && hold ? hold : undefined}
        accessibilityRole={link ? "link" : undefined}
        style={[sp.b && { fontWeight: "700", color: light ? "#fff" : C.ink }, sp.i && { fontStyle: "italic" }, sp.s && { textDecorationLine: "line-through" }, sp.code && [s.code, { fontSize: size - 2 }, light && { backgroundColor: "rgba(0,0,0,0.22)" }], link ? { color: light ? "#fff" : C.accentSoft, textDecorationLine: "underline" } : null]}
      >
        {sp.text}
      </Text>
    );
  });
}

function Code({ text, lang, roomy }: { text: string; lang: string; roomy?: boolean }) {
  const copy = useCopy();
  const hold = useContext(HoldContext);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1600);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <View style={[s.pre, roomy && s.well]}>
      <View style={[s.preHead, roomy && { minHeight: 34, paddingHorizontal: 12 }]}>
        <T style={{ flex: 1, fontFamily: mono, fontSize: 11.5, lineHeight: 16, color: C.muted }} numberOfLines={1}>{lang || "code"}</T>
        <Pressable
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Copy code"
          onPress={() => {
            copy(text, "Code copied");
            setDone(true);
          }}
          style={({ pressed }) => [{ flexDirection: "row", alignItems: "center", gap: 5 }, pressed && { opacity: 0.6 }]}
        >
          <Icon name={done ? "check" : "copy"} size={13} color={done ? C.ok : C.dim} />
          <T style={{ fontSize: 12, lineHeight: 16, color: C.dim }}>{done ? "Copied" : "Copy"}</T>
        </Pressable>
      </View>
      <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={{ padding: roomy ? 12 : 10 }} indicatorStyle="white" nestedScrollEnabled directionalLockEnabled>
        <T selectable={!hold} style={{ fontFamily: mono, fontSize: roomy ? 13 : 12.5, lineHeight: roomy ? 20 : 18, color: C.soft }}>{text}</T>
      </ScrollView>
    </View>
  );
}

function Blocks({ blocks, light, size }: { blocks: Block[]; light?: boolean; size: number }) {
  const hold = useContext(HoldContext);
  // iOS drops taps on links inside selectable text.
  const selectable = (spans: Span[]) => !hold && !spans.some((sp) => sp.doc);
  const base = { fontSize: size, lineHeight: Math.round(size * 1.45), color: light ? "#fff" : C.soft };
  return (
    <View style={{ gap: 8 }}>
      {blocks.map((b, i) => {
        switch (b.t) {
          case "p":
            return <T key={i} selectable={selectable(b.spans)} style={base}><Spans spans={b.spans} light={light} size={size} /></T>;
          case "h": {
            const fs = size + (b.level === 1 ? 4 : b.level === 2 ? 2 : 0.5);
            return <T key={i} selectable={selectable(b.spans)} accessibilityRole="header" style={[base, { fontSize: fs, lineHeight: fs * 1.3, fontWeight: "700", color: light ? "#fff" : C.ink, marginTop: i ? 4 : 0 }]}><Spans spans={b.spans} light={light} size={fs} /></T>;
          }
          case "code":
            return <Code key={i} text={b.text} lang={b.lang} />;
          case "quote":
            return <View key={i} style={s.quote}><Blocks blocks={b.blocks} light={light} size={size} /></View>;
          case "hr":
            return <View key={i} style={{ height: 1, backgroundColor: C.rail, marginVertical: 4 }} />;
          case "li":
            return (
              <View key={i} style={{ flexDirection: "row", gap: 7, paddingLeft: b.depth * 14, marginTop: blocks[i - 1]?.t === "li" ? -4 : 0 }}>
                <T style={[base, { color: light ? "#fff" : C.muted, minWidth: 12 }]}>{b.marker}</T>
                <T selectable={selectable(b.spans)} style={[base, { flexShrink: 1 }]}><Spans spans={b.spans} light={light} size={size} /></T>
              </View>
            );
          case "table":
            return (
              <ScrollView key={i} horizontal style={[s.pre, { flexGrow: 0 }]}>
                <View>
                  {b.rows.map((r, ri) => (
                    <View key={ri} style={{ flexDirection: "row", borderTopWidth: ri ? 1 : 0, borderColor: C.hair }}>
                      {r.map((c, ci) => (
                        <T key={ci} style={{ width: 120, padding: 7, fontSize: 13, lineHeight: 18, color: ri ? C.soft : C.ink, fontWeight: ri ? "400" : "600" }}><Spans spans={c} size={13} /></T>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            );
          default:
            return null;
        }
      })}
    </View>
  );
}

/** Chat text. `marked` is a flattened preview from `reportLead`. */
export const Markdown = memo(function Markdown({ text, light, size = 15, marked }: { text: string; light?: boolean; size?: number; marked?: boolean }) {
  const docs = useDocs();
  const blocks = useMemo(() => (marked ? [] : parseMarkdown(text, docs)), [text, docs, marked]);
  if (marked) return <T style={{ fontSize: size, lineHeight: Math.round(size * 1.45), color: C.soft }}><Marked text={text} /></T>;
  return <Blocks blocks={blocks} light={light} size={size} />;
});

// ---------- Reading a whole document ----------

/** `width` is the text column. `jump` follows a link to a heading in the same file. */
export type Reading = { width: number; jump: (anchor: string) => void };
export const ReadingContext = createContext<Reading>({ width: 340, jump: () => {} });

const BODY = 16;
const LEAD = 26;
const body: TextStyle = { fontSize: BODY, lineHeight: LEAD, color: ink(0.86) };

function ReadSpans({ spans, size }: { spans: Span[]; size: number }) {
  const { jump } = useContext(ReadingContext);
  return spans.map((sp, i) => {
    const look: StyleProp<TextStyle> = [
      sp.b && { fontWeight: "700", color: C.ink },
      sp.i && { fontStyle: "italic" },
      sp.s ? { textDecorationLine: "line-through", color: C.dim } : sp.u ? { textDecorationLine: "underline" } : null,
      sp.mark && { backgroundColor: alpha(C.warn, 0.25), color: C.ink },
      sp.code && [s.code, { fontSize: Math.round((size - 2.5) * 2) / 2, color: C.ink, backgroundColor: ink(0.08) }],
    ];
    if (sp.img) {
      const link = webLink(sp.href);
      const inner = <Text style={{ color: C.muted, fontSize: size - 2, fontStyle: "italic" }}>{`[${sp.text}]`}</Text>;
      if (sp.doc) return <DocSpan key={i} doc={sp.doc} anchor={sp.href}>{inner}</DocSpan>;
      return link ? <Text key={i} onPress={() => visit(link)} accessibilityRole="link">{inner}</Text> : <Text key={i}>{inner}</Text>;
    }
    if (sp.doc) return <DocSpan key={i} doc={sp.doc} anchor={sp.href ?? sp.doc.ref} code={sp.code} style={look}>{sp.text}</DocSpan>;
    if (sp.note) return <Text key={i} style={{ color: C.accentSoft, fontSize: size - 4, fontWeight: "600" }}>{sp.text}</Text>;
    const link = webLink(sp.href);
    const here = sp.href && sp.href.length > 1 && sp.href[0] === "#" ? sp.href.slice(1) : "";
    if (!link && !here) return <Text key={i} style={look}>{sp.text}</Text>;
    const go = link ? () => visit(link) : () => {
      let a = here;
      try {
        a = decodeURIComponent(here);
      } catch {}
      jump(a);
    };
    return <Text key={i} onPress={go} accessibilityRole="link" style={[look, { color: C.accentSoft, textDecorationLine: "underline" }]}>{sp.text}</Text>;
  });
}

/** iOS drops taps on links inside selectable text. */
const pickable = (spans: Span[]) => !spans.some((sp) => sp.doc || sp.href);

const HEADS: [number, number, "700" | "600"][] = [[27, 33, "700"], [21, 27, "700"], [18, 24, "600"], [16, 23, "600"], [15, 21, "600"], [14, 20, "600"]];

const ALERTS: Record<string, [string, IconName]> = {
  note: [C.accentSoft, "info"], info: [C.accentSoft, "info"], abstract: [C.accentSoft, "list"], todo: [C.accentSoft, "plan"],
  tip: [C.ok, "bolt"], success: [C.ok, "check"], important: ["#b48cf2", "flag"], example: ["#b48cf2", "list"],
  warning: [C.warn, "alert"], question: [C.warn, "info"], caution: [C.err, "alert"], danger: [C.err, "alert"], bug: [C.err, "alert"],
};

function gapBefore(b: Block, prev: Block | undefined): number {
  if (!prev) return 0;
  if (b.t === "h") return b.level <= 2 ? 28 : 22;
  if (prev.t === "h") return 10;
  if (b.t === "hr" || prev.t === "hr") return 22;
  if (b.t === "li" && prev.t === "li") return 7;
  if (b.indent && (prev.t === "li" || prev.indent)) return 8;
  if (b.t === "image" && prev.t === "image") return 6;
  return 15;
}

function Task({ done }: { done: boolean }) {
  return (
    <View style={{ height: LEAD, justifyContent: "center" }} accessible accessibilityRole="checkbox" accessibilityState={{ checked: done, disabled: true }}>
      <View style={[s.task, done && { backgroundColor: alpha(C.ok, 0.22), borderColor: alpha(C.ok, 0.6) }]}>{done ? <Icon name="check" size={11} color={C.ok} weight={3.2} /> : null}</View>
    </View>
  );
}

function Table({ rows, align, width }: { rows: Span[][][]; align?: Align[]; width: number }) {
  const cols = useMemo(() => columns(rows, width - 2), [rows, width]);
  return (
    <View style={[s.pre, s.well, { backgroundColor: C.fill }]}>
      <ScrollView horizontal bounces={false} indicatorStyle="white" nestedScrollEnabled directionalLockEnabled>
        <View>
          {rows.map((r, ri) => (
            <View key={ri} style={[{ flexDirection: "row" }, ri ? { borderTopWidth: 1, borderColor: C.hair, backgroundColor: ri % 2 ? "transparent" : ink(0.025) } : { backgroundColor: ink(0.06) }]}>
              {cols.map((w, ci) => (
                <T key={ci} style={{ width: w, paddingHorizontal: 11, paddingVertical: 8, fontSize: 14, lineHeight: 20, color: ri ? C.soft : C.ink, fontWeight: ri ? "400" : "600", textAlign: align?.[ci] ?? "left" }}>
                  <ReadSpans spans={r[ci] ?? []} size={14} />
                </T>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

function Picture({ b }: { b: Extract<Block, { t: "image" }> }) {
  const open = useOpenDoc();
  const link = webLink(b.href);
  const go = b.doc && open ? () => open(b.doc!, anchorOf(b.href ?? b.doc!.ref)) : link ? () => visit(link) : undefined;
  const host = /^https?:\/\/([^/?#]+)/i.exec(b.src)?.[1];
  return (
    <Pressable disabled={!go} onPress={go} accessibilityRole={go ? "link" : "image"} accessibilityLabel={`Image: ${b.alt}`} style={({ pressed }) => [s.picture, pressed && { backgroundColor: ink(0.1) }]}>
      <Icon name="image" size={16} color={C.muted} weight={1.8} />
      <View style={{ flexShrink: 1 }}>
        <T style={{ fontSize: 13.5, lineHeight: 18, color: C.dim }} numberOfLines={2}>{b.alt}</T>
        <T style={{ fontSize: 11.5, lineHeight: 15, color: C.faint }} numberOfLines={1}>{host ? `Image from ${host}` : "Image not shown here"}</T>
      </View>
      {go ? <Icon name="forward" size={13} color={C.faint} /> : null}
    </Pressable>
  );
}

function FrontMatter({ fields, raw }: { fields: Meta[]; raw: string }) {
  const [all, setAll] = useState(false);
  if (!fields.length) return <Code text={raw} lang="front matter" roomy />;
  const folds = fields.length > 4;
  const linked = fields.some((f) => f.spans);
  return (
    <Pressable disabled={!folds} onPress={() => { haptic.tap(); setAll(!all); }} accessible={linked ? false : undefined} accessibilityRole={folds ? "button" : undefined} accessibilityState={folds ? { expanded: all } : undefined} style={s.meta}>
      {(folds && !all ? fields.slice(0, 3) : fields).map((f, i) => (
        <View key={i} style={{ flexDirection: "row", gap: 12 }}>
          <T style={[s.metaKey]} numberOfLines={1}>{f.key.replace(/[_-]+/g, " ")}</T>
          {f.spans ? <T style={s.metaValue}><ReadSpans spans={f.spans} size={13} /></T> : <T style={s.metaValue} numberOfLines={all || !folds ? 8 : 2}>{f.value}</T>}
        </View>
      ))}
      {folds ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingTop: 2 }}>
          <T style={{ fontSize: 12.5, lineHeight: 17, color: C.dim, fontWeight: "600" }}>{all ? "Show less" : `${fields.length - 3} more`}</T>
          <Turn on={all} icon="down" to={180} size={11} color={C.dim} />
        </View>
      ) : null}
    </Pressable>
  );
}

const STEP = 20;

function ReadBlock({ b }: { b: Block }) {
  const { width } = useContext(ReadingContext);
  switch (b.t) {
    case "p":
      return <T selectable={pickable(b.spans)} style={body}><ReadSpans spans={b.spans} size={BODY} /></T>;
    case "h": {
      const [fs, lh, weight] = HEADS[Math.min(5, b.level - 1)];
      return (
        <View style={b.level === 2 ? s.underlined : null}>
          <T selectable={pickable(b.spans)} accessibilityRole="header" style={{ fontSize: fs, lineHeight: lh, fontWeight: weight, letterSpacing: b.level <= 2 ? -0.4 : -0.1, color: b.level === 6 ? C.dim : C.ink }}>
            <ReadSpans spans={b.spans} size={fs} />
          </T>
        </View>
      );
    }
    case "code":
      return <Code text={b.text} lang={b.lang} roomy />;
    case "hr":
      return <View style={{ height: 1, backgroundColor: C.rail }} />;
    case "li": {
      const bullet = b.marker === "•";
      return (
        <View style={{ flexDirection: "row", gap: 9, paddingLeft: b.depth * STEP }}>
          {b.task !== undefined ? <Task done={b.task} /> : bullet ? (
            <View style={{ width: 14, height: LEAD, alignItems: "center", justifyContent: "center" }}>
              <View style={[{ width: 5, height: 5, borderRadius: 3, backgroundColor: C.muted }, b.depth % 2 ? { backgroundColor: "transparent", borderWidth: 1.2, borderColor: C.muted, width: 6, height: 6 } : null]} />
            </View>
          ) : (
            <T style={[body, { color: C.muted, minWidth: 18, fontVariant: ["tabular-nums"] }]}>{b.marker}</T>
          )}
          <T selectable={pickable(b.spans)} style={[body, { flex: 1 }, b.task && { color: C.muted }]}><ReadSpans spans={b.spans} size={BODY} /></T>
        </View>
      );
    }
    case "quote": {
      if (b.alert) {
        const [tone, icon] = ALERTS[b.alert] ?? ALERTS.note;
        return (
          <View style={[s.alert, { backgroundColor: alpha(tone, 0.08), borderColor: alpha(tone, 0.22) }]}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name={icon} size={15} color={tone} />
              <T style={{ fontSize: 14, lineHeight: 19, fontWeight: "600", color: tone, textTransform: "capitalize" }}>{b.alert}</T>
            </View>
            {b.blocks.length ? <ReadBlocks blocks={b.blocks} inset={28} /> : null}
          </View>
        );
      }
      return <View style={s.aside}><ReadBlocks blocks={b.blocks} inset={17} /></View>;
    }
    case "table":
      return <Table rows={b.rows} align={b.align} width={width - (b.indent ?? 0) * STEP} />;
    case "image":
      return <Picture b={b} />;
    case "meta":
      return <FrontMatter fields={b.fields} raw={b.raw} />;
  }
}

/** Part of a document, set for reading. `prev` is the block drawn just above. */
export const ReadBlocks = memo(function ReadBlocks({ blocks, prev, inset = 0 }: { blocks: Block[]; prev?: Block; inset?: number }) {
  const outer = useContext(ReadingContext);
  const inner = useMemo(() => (inset ? { ...outer, width: outer.width - inset } : outer), [outer, inset]);
  const list = (
    <View>
      {blocks.map((b, i) => (
        <View key={i} style={{ marginTop: gapBefore(b, i ? blocks[i - 1] : prev), marginLeft: b.indent ? (b.indent - 1) * STEP + 23 : 0 }}>
          <ReadBlock b={b} />
        </View>
      ))}
    </View>
  );
  return inset ? <ReadingContext.Provider value={inner}>{list}</ReadingContext.Provider> : list;
});

const s = StyleSheet.create({
  code: { fontFamily: mono, fontSize: 13, backgroundColor: ink(0.1) },
  pre: { backgroundColor: "rgba(0,0,0,0.35)", borderWidth: 1, borderColor: C.hair, borderRadius: 10, overflow: "hidden", minWidth: 160 },
  preHead: { flexDirection: "row", alignItems: "center", gap: 16, minHeight: 30, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: C.hair },
  quote: { borderLeftWidth: 2, borderColor: ink(0.25), paddingLeft: 10, opacity: 0.85 },
  well: { backgroundColor: "#141414", borderRadius: 12, borderCurve: "continuous" },
  underlined: { paddingBottom: 8, borderBottomWidth: 1, borderColor: C.hair },
  task: { width: 17, height: 17, borderRadius: 5, borderWidth: 1.5, borderColor: C.faint, alignItems: "center", justifyContent: "center" },
  aside: { borderLeftWidth: 3, borderColor: ink(0.22), paddingLeft: 14, paddingVertical: 2, opacity: 0.85 },
  alert: { borderWidth: 1, borderRadius: 12, borderCurve: "continuous", paddingHorizontal: 13, paddingVertical: 11, gap: 6 },
  picture: { flexDirection: "row", alignItems: "center", gap: 10, alignSelf: "flex-start", maxWidth: "100%", paddingHorizontal: 12, paddingVertical: 9, borderRadius: 11, borderWidth: 1, borderStyle: "dashed", borderColor: ink(0.18), backgroundColor: C.fill },
  meta: { gap: 7, paddingHorizontal: 13, paddingVertical: 11, borderRadius: 12, borderCurve: "continuous", backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair },
  metaKey: { width: 92, fontSize: 12.5, lineHeight: 18, color: C.muted, textTransform: "capitalize" },
  metaValue: { flex: 1, fontSize: 13, lineHeight: 18, color: C.soft },
});
