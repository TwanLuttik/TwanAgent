import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import type { DocRef } from "../client/docs";
import { docIndex, type DocIndex } from "../lib/docs";
import { docsIn, isMarked, markedPlain, plain, rawSpans, unmark } from "../lib/markdown";
import type { Doc } from "../protocol/types";
import { T } from "./controls";
import { Icon } from "./Icon";
import { alpha, C, mono } from "./theme";

/** Set where a long press on the whole message replaces per-paragraph selection. */
export const HoldContext = createContext<(() => void) | null>(null);

/** Opens a document above the current screen. `anchor` is a heading to jump to. */
export type OpenDoc = (doc: DocRef, anchor?: string) => void;
export const OpenDocContext = createContext<OpenDoc | null>(null);
export const useOpenDoc = () => useContext(OpenDocContext);

const Index = createContext<DocIndex | null>(null);
export const useDocs = () => useContext(Index);

/** Makes the references of one message tappable inside it. */
export function DocScope({ docs, children }: { docs: readonly Doc[] | undefined; children: ReactNode }) {
  const open = useContext(OpenDocContext);
  // Updates resend the same list, which shouldn't reparse the text.
  const key = docs?.length ? JSON.stringify(docs) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const index = useMemo(() => (open && key ? docIndex(docs) : null), [key, !!open]);
  return <Index.Provider value={index}>{children}</Index.Provider>;
}

/** The heading a reference points at, as in `guide.md#setup`. */
export function anchorOf(ref: string | undefined): string | undefined {
  const at = ref ? ref.indexOf("#") : -1;
  if (!ref || at < 0) return undefined;
  let a = ref.slice(at + 1);
  try {
    a = decodeURIComponent(a);
  } catch {}
  return a && !/^L\d+/.test(a) ? a : undefined;
}

const underline: TextStyle = Platform.OS === "ios" ? { textDecorationLine: "underline", textDecorationColor: alpha(C.accentSoft, 0.55) } : { textDecorationLine: "underline" };

/** How a document reference looks inside running text. */
export function docStyle(light?: boolean, code?: boolean): TextStyle {
  if (light) return { color: "#fff", ...underline, textDecorationColor: "rgba(255,255,255,0.8)", ...(code ? { backgroundColor: "rgba(255,255,255,0.16)" } : { fontWeight: "600" as const }) };
  return code ? { color: C.accentSoft, backgroundColor: alpha(C.accent, 0.2), ...underline } : { color: C.accentSoft, ...underline };
}

export function DocSpan({ doc, anchor, light, code, style, children }: { doc: Doc; anchor?: string; light?: boolean; code?: boolean; style?: StyleProp<TextStyle>; children: ReactNode }) {
  const open = useContext(OpenDocContext);
  const hold = useContext(HoldContext);
  return (
    <Text onPress={() => open?.(doc, anchorOf(anchor ?? doc.ref))} onLongPress={hold ?? undefined} accessibilityRole="link" accessibilityHint={`Opens ${doc.name}`} style={[style, docStyle(light, code)]}>
      {children}
    </Text>
  );
}

const bareMarks = (t: string) => t.replace(/`|\*\*/g, "");

/** The documents `text` refers to here. */
export function useDocsIn(text: string): Doc[] {
  const docs = useContext(Index);
  return useMemo(() => docsIn(text, docs), [text, docs]);
}

/** Plain text with its document references tappable. Goes inside a Text. `strip` drops backticks and bold marks. */
export function Linked({ text, light, strip }: { text: string; light?: boolean; strip?: boolean }) {
  const docs = useContext(Index);
  const parts = useMemo(() => (docs ? rawSpans(text, docs) : null), [text, docs]);
  if (!parts || !parts.some((p) => p.doc)) return <>{strip ? bareMarks(text) : text}</>;
  return (
    <>
      {parts.map((p, i) => (p.doc ? <DocSpan key={i} doc={p.doc} light={light}>{p.text}</DocSpan> : strip ? bareMarks(p.text) : p.text))}
    </>
  );
}

export function Marked({ text }: { text: string }) {
  const docs = useContext(Index);
  const parts = useMemo(() => (docs ? unmark(text, docs) : [{ text }]), [text, docs]);
  return (
    <>
      {parts.map((p, i) => (p.doc ? <DocSpan key={i} doc={p.doc}>{p.text}</DocSpan> : p.text))}
    </>
  );
}

/** One flattened line of markdown, keeping its document links. Goes inside a Text. */
export function Preview({ text }: { text: string }) {
  const docs = useContext(Index);
  const flat = useMemo(() => (docs ? markedPlain(text, docs) : plain(text)), [text, docs]);
  return docs && isMarked(flat) ? <Marked text={flat} /> : <>{flat}</>;
}

/** A whole path that opens its document. */
export function DocPath({ doc, path, size = 12, style }: { doc: Doc; path: string; size?: number; style?: StyleProp<ViewStyle> }) {
  const open = useContext(OpenDocContext);
  return (
    <Pressable
      onPress={() => open?.(doc, anchorOf(doc.ref))}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 10 }}
      accessibilityRole="link"
      accessibilityLabel={`Open ${doc.name}`}
      style={({ pressed }) => [s.path, pressed && { backgroundColor: alpha(C.accent, 0.3) }, style]}
    >
      <Icon name="doc" size={size + 1} color={C.accentSoft} />
      <T style={{ fontFamily: mono, fontSize: size, lineHeight: size + 5, color: C.accentSoft, flexShrink: 1 }} numberOfLines={1} ellipsizeMode="head">{path}</T>
      <Icon name="right" size={10} color={alpha(C.accentSoft, 0.8)} weight={2.6} />
    </Pressable>
  );
}

/** Documents named in text that is cut short or out of view. */
export function DocChips({ docs, style }: { docs: readonly Doc[]; style?: StyleProp<ViewStyle> }) {
  if (!docs.length) return null;
  return (
    <View style={[s.chips, style]}>
      {docs.map((d) => <DocPath key={d.id} doc={d} path={d.name} />)}
    </View>
  );
}

const s = StyleSheet.create({
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  path: { flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start", maxWidth: "100%", minHeight: 26, paddingHorizontal: 7, borderRadius: 7, backgroundColor: alpha(C.accent, 0.16) },
});
