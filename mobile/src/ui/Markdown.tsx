import { createContext, memo, useContext, useEffect, useMemo, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useCopy } from "../hooks/useCopy";
import { parseMarkdown, type Block, type Span } from "../lib/markdown";
import { T } from "./controls";
import { Icon } from "./Icon";
import { C, ink, mono } from "./theme";

/** Set where a long press on the whole message replaces per-paragraph selection. */
export const HoldContext = createContext<(() => void) | null>(null);

function Spans({ spans, light, size }: { spans: Span[]; light?: boolean; size: number }) {
  const hold = useContext(HoldContext);
  return spans.map((sp, i) => {
    const link = sp.href && /^(https?:|mailto:)/i.test(sp.href) ? sp.href : undefined;
    return (
      <Text
        key={i}
        onPress={link ? () => void Linking.openURL(link).catch(() => {}) : undefined}
        onLongPress={link && hold ? hold : undefined}
        accessibilityRole={link ? "link" : undefined}
        style={[sp.b && { fontWeight: "700", color: light ? "#fff" : C.ink }, sp.i && { fontStyle: "italic" }, sp.s && { textDecorationLine: "line-through" }, sp.code && [s.code, { fontSize: size - 2 }, light && { backgroundColor: "rgba(0,0,0,0.22)" }], link ? { color: light ? "#fff" : C.accentSoft, textDecorationLine: "underline" } : null]}
      >
        {sp.text}
      </Text>
    );
  });
}

function Code({ text, lang }: { text: string; lang: string }) {
  const copy = useCopy();
  const hold = useContext(HoldContext);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1600);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <View style={s.pre}>
      <View style={s.preHead}>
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
      <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={{ padding: 10 }} indicatorStyle="white">
        <T selectable={!hold} style={{ fontFamily: mono, fontSize: 12.5, lineHeight: 18, color: C.soft }}>{text}</T>
      </ScrollView>
    </View>
  );
}

function Blocks({ blocks, light, size }: { blocks: Block[]; light?: boolean; size: number }) {
  const selectable = !useContext(HoldContext);
  const base = { fontSize: size, lineHeight: Math.round(size * 1.45), color: light ? "#fff" : C.soft };
  return (
    <View style={{ gap: 8 }}>
      {blocks.map((b, i) => {
        switch (b.t) {
          case "p":
            return <T key={i} selectable={selectable} style={base}><Spans spans={b.spans} light={light} size={size} /></T>;
          case "h": {
            const fs = size + (b.level === 1 ? 4 : b.level === 2 ? 2 : 0.5);
            return <T key={i} selectable={selectable} accessibilityRole="header" style={[base, { fontSize: fs, lineHeight: fs * 1.3, fontWeight: "700", color: light ? "#fff" : C.ink, marginTop: i ? 4 : 0 }]}><Spans spans={b.spans} light={light} size={fs} /></T>;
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
                <T selectable={selectable} style={[base, { flexShrink: 1 }]}><Spans spans={b.spans} light={light} size={size} /></T>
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
        }
      })}
    </View>
  );
}

export const Markdown = memo(function Markdown({ text, light, size = 15 }: { text: string; light?: boolean; size?: number }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <Blocks blocks={blocks} light={light} size={size} />;
});

const s = StyleSheet.create({
  code: { fontFamily: mono, fontSize: 13, backgroundColor: ink(0.1) },
  pre: { backgroundColor: "rgba(0,0,0,0.35)", borderWidth: 1, borderColor: C.hair, borderRadius: 10, overflow: "hidden", minWidth: 160 },
  preHead: { flexDirection: "row", alignItems: "center", gap: 16, minHeight: 30, paddingHorizontal: 10, borderBottomWidth: 1, borderColor: C.hair },
  quote: { borderLeftWidth: 2, borderColor: ink(0.25), paddingLeft: 10, opacity: 0.85 },
});
