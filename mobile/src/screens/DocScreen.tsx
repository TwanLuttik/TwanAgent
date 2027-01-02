import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Platform, Pressable, RefreshControl, ScrollView, Share, StyleSheet, useWindowDimensions, View, type DimensionValue, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { DocRef } from "../client/docs";
import { useToast } from "../hooks/useAction";
import { useFollow, useLinger, usePresence } from "../hooks/useAnimate";
import { useClient } from "../hooks/useClient";
import { useCopy } from "../hooks/useCopy";
import { useDoc } from "../hooks/useDoc";
import { motionReduced, useNow } from "../hooks/useMotion";
import { docIndex, editedAgo, fileSize, folderOf, readMinutes, utf8Size } from "../lib/docs";
import { parseDocument, type Block } from "../lib/markdown";
import { chunk, findAnchor, sourceChunks, type Chunk, type SourceChunk } from "../lib/reading";
import type { DocStart } from "../lib/stack";
import { haptic } from "../platform/native";
import type { DocData } from "../protocol/types";
import { Fade } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Empty, Glyph, Pill, Rise, T } from "../ui/controls";
import { OpenDocContext, useOpenDoc, type OpenDoc } from "../ui/DocLinks";
import { BackButton, CONTROL, Glass, Header, RoundButton } from "../ui/Header";
import { Icon, type IconName } from "../ui/Icon";
import { ReadBlocks, ReadingContext, type Reading } from "../ui/Markdown";
import { Bone, Pane, Shimmer } from "../ui/Motion";
import { alpha, C, ink, mono } from "../ui/theme";

const SIDE = 20;
const COLUMN = 680;
/** Android passes shared text through a binder with a hard size limit. */
const SHARE_MAX = Platform.OS === "android" ? 100_000 : Infinity;

const parsed = new WeakMap<DocData, Chunk[]>();
function chunksOf(d: DocData): Chunk[] {
  let c = parsed.get(d);
  if (!c) parsed.set(d, (c = chunk(parseDocument(d.text, docIndex(d.docs)))));
  return c;
}

const wide = (blocks: readonly Block[]): boolean => blocks.some((b) => b.t === "code" || b.t === "table" || (b.t === "quote" && wide(b.blocks)));

function Tool({ icon, label, on, onPress }: { icon: IconName; label: string; on?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} hitSlop={{ top: 4, bottom: 4 }} accessibilityRole="button" accessibilityLabel={label} accessibilityState={on === undefined ? undefined : { selected: on }} style={({ pressed }) => [s.tool, on && { backgroundColor: ink(0.16) }, pressed && { opacity: 0.55 }]}>
      <Icon name={icon} size={18} weight={2} color={icon === "check" ? C.ok : C.ink} />
    </Pressable>
  );
}

function Skeleton() {
  const para = (ws: DimensionValue[]) => <View style={{ gap: 13 }}>{ws.map((w, i) => <Bone key={i} w={w} h={12} />)}</View>;
  return (
    <Shimmer label="Loading file" style={[s.column, { gap: 26, paddingTop: 14 }]}>
      <Bone w={150} h={10} />
      <Bone w="68%" h={24} r={8} />
      {para(["100%", "94%", "97%", "58%"])}
      <Bone w="42%" h={18} r={7} />
      {para(["96%", "100%", "72%"])}
      <Bone w="100%" h={110} r={12} />
    </Shimmer>
  );
}

function Cut({ d, end }: { d: DocData; end?: boolean }) {
  const shown = useMemo(() => fileSize(Math.min(d.bytes, utf8Size(d.text))), [d]);
  return (
    <View style={s.cut}>
      <Icon name="info" size={15} color={C.warn} />
      <T style={{ flex: 1, fontSize: 13, lineHeight: 18, color: C.soft }}>
        {end ? `The preview ends here. Open the file on your computer to read the rest.` : `Showing the first ${shown} of ${fileSize(d.bytes)}.`}
      </T>
    </View>
  );
}

function Facts({ d, updating }: { d: DocData; updating: boolean }) {
  const now = useNow(60000);
  const minutes = useMemo(() => (d.text.length > 1500 && !d.truncated ? readMinutes(d.text) : 0), [d]);
  const late = useLinger(updating, 500);
  const facts = [fileSize(d.bytes), d.modified_at ? editedAgo(d.modified_at, now) : "", minutes ? `${minutes} min read` : ""].filter(Boolean);
  return (
    <View style={{ gap: 14, marginBottom: 18 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 18 }}>
        <T style={s.facts} numberOfLines={1}>{facts.join("  ·  ")}</T>
        {late ? <Glyph state="active" size={12} /> : null}
      </View>
      {d.truncated ? <Cut d={d} /> : null}
    </View>
  );
}

const Cell = memo(function Cell({ c }: { c: Chunk }) {
  return <View style={s.column}><ReadBlocks blocks={c.blocks} prev={c.prev} /></View>;
});

const SourceCell = memo(function SourceCell({ c, gutter }: { c: SourceChunk; gutter: number }) {
  return (
    <View style={{ paddingHorizontal: 12 }}>
      {c.lines.map((l, i) => (
        <View key={i} style={{ flexDirection: "row", gap: 12 }}>
          <T style={[s.src, { width: gutter, textAlign: "right", color: ink(0.28) }]} accessible={false}>{c.first + i}</T>
          <T selectable style={[s.src, { flex: 1 }, /^#{1,6}\s/.test(l) && { color: C.accentSoft }]}>{l || " "}</T>
        </View>
      ))}
    </View>
  );
});

const LIST = { style: { flex: 1 }, indicatorStyle: "white", initialNumToRender: 6, maxToRenderPerBatch: 4, updateCellsBatchingPeriod: 40, windowSize: 9, scrollEventThrottle: 32 } as const;
/** Skips most of the space above a heading that opens a cell. */
const lead = (c: Chunk) => (c.prev && c.blocks[0].t === "h" ? -12 : 8);
const keyOf = (c: { key: string }) => c.key;
const renderCell = ({ item }: { item: Chunk }) => <Cell c={item} />;

type Props = DocStart & { backTo?: string; onBack: () => void; /** Whether content scrolls sideways. */ onWide?: (wide: boolean) => void };

/** Reads one markdown file from the captain's host. */
export function DocScreen({ doc, anchor, source: startSource = false, backTo, onBack, onWide }: Props) {
  const client = useClient();
  const insets = useSafeAreaInsets();
  const win = useWindowDimensions();
  const toast = useToast();
  const copy = useCopy();
  const openAbove = useOpenDoc();
  const { data, cached, error, loading, refreshing, refresh, retry } = useDoc(doc);
  const [source, setSource] = useState(startSource);
  const [seen, setSeen] = useState({ read: !startSource, source: startSource });
  const [copied, setCopied] = useState(false);
  const [far, setFar] = useState(false);

  const name = data?.name || doc.name || "Document";
  const path = data ? data.path : doc.path;
  const where = useMemo(() => {
    const folder = folderOf(path);
    if (folder) return folder;
    const st = client.getState();
    const cap = st.chat?.chat?.captain ?? st.captains.find((r) => r.captain.id === st.chat?.captainId)?.captain;
    return path ? cap?.project || "Project root" : cap?.name || "Markdown";
  }, [path, client, !!data]);

  const chunks = useMemo(() => (data ? chunksOf(data) : []), [data]);
  const lines = useMemo(() => (data && seen.source ? sourceChunks(data.text) : []), [data, seen.source]);
  const gutter = useMemo(() => {
    const last = lines[lines.length - 1];
    return String(last ? last.first + last.lines.length : 0).length * 8 + 4;
  }, [lines]);

  const sideways = useMemo(() => !source && chunks.some((c) => wide(c.blocks)), [chunks, source]);
  useEffect(() => onWide?.(sideways), [sideways, onWide]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  const reader = useRef<FlatList<Chunk>>(null);
  const raw = useRef<FlatList<SourceChunk>>(null);
  const progress = useSharedValue(0);
  const spots = useRef({ read: { p: 0, far: false }, source: { p: 0, far: false } });
  const tries = useRef(0);

  const jump = useCallback((a: string) => {
    const at = findAnchor(chunks, a);
    if (at < 0) return toast("That section isn't in this file");
    haptic.tap();
    tries.current = 0;
    reader.current?.scrollToIndex({ index: at, viewOffset: lead(chunks[at]), animated: !motionReduced() });
  }, [chunks, toast]);

  const landed = useRef(!anchor);
  useEffect(() => {
    if (landed.current || !chunks.length || !anchor) return;
    const t = setTimeout(() => {
      landed.current = true;
      const at = findAnchor(chunks, anchor);
      if (at > 0) reader.current?.scrollToIndex({ index: at, viewOffset: lead(chunks[at]), animated: false });
    }, 350);
    return () => clearTimeout(t);
  }, [chunks, anchor]);

  const width = Math.min(win.width, COLUMN) - SIDE * 2;
  const reading = useMemo<Reading>(() => ({ width, jump }), [width, jump]);

  // A link to this same file only moves within it.
  const open = useCallback<OpenDoc>((next: DocRef, a?: string) => {
    if (next.id === doc.id && (next.member_id ?? "") === (doc.member_id ?? "")) {
      if (a) jump(a);
      else reader.current?.scrollToOffset({ offset: 0, animated: !motionReduced() });
    } else openAbove?.(next, a);
  }, [doc, jump, openAbove]);

  const track = (k: "read" | "source") => (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset: o, contentSize: c, layoutMeasurement: l } = e.nativeEvent;
    const room = c.height - l.height;
    const spot = spots.current[k];
    spot.p = room > l.height * 2 ? Math.min(1, Math.max(0, o.y / room)) : 0;
    spot.far = o.y > l.height * 2.5;
    progress.value = spot.p;
    setFar(spot.far);
  };
  const bar = useAnimatedStyle(() => ({ opacity: progress.value > 0.01 ? 1 : 0, transform: [{ scaleX: progress.value }] }));

  const flip = () => {
    haptic.tap();
    const k = source ? "read" : "source";
    setSource(!source);
    setSeen((v) => (v[k] ? v : { ...v, [k]: true }));
    progress.value = spots.current[k].p;
    setFar(spots.current[k].far);
  };
  const share = () => {
    if (!data) return;
    haptic.tap();
    const text = data.text.length > SHARE_MAX ? `${data.text.slice(0, SHARE_MAX)}\n…` : data.text;
    void Share.share({ title: name, message: text }, { subject: name }).catch(() => toast("Couldn't share that"));
  };
  const toTop = () => {
    haptic.tap();
    (source ? raw.current : reader.current)?.scrollToOffset({ offset: 0, animated: !motionReduced() });
  };

  const empty = !!data && !data.text.trim();
  const pull = () => <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} />;
  const pad = { paddingTop: 8, paddingBottom: insets.bottom + 48 };
  const head = data ? <View style={s.column}><Facts d={data} updating={loading && !refreshing} /></View> : undefined;
  const foot = data?.truncated ? <View style={[s.column, { marginTop: 28 }]}><Cut d={data} end /></View> : undefined;
  const renderSource = useCallback(({ item }: { item: SourceChunk }) => <SourceCell c={item} gutter={gutter} />, [gutter]);

  const topShown = usePresence(far, 180);
  const topV = useFollow(far ? 1 : 0, 180);
  const topMove = useAnimatedStyle(() => ({ opacity: topV.value, transform: [{ translateY: (1 - topV.value) * 10 }] }));

  let content;
  if (!data || empty) {
    content = !data && !error ? <Skeleton /> : (
      <ScrollView style={{ flex: 1 }} refreshControl={pull()} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: insets.bottom + 60 }}>
        {empty ? (
          <Empty icon="doc" title="This file is empty" text={data?.modified_at ? `${editedAgo(data.modified_at)}. There's nothing in it yet.` : "There's nothing in it yet."} />
        ) : error?.kind === "gone" ? (
          <Empty icon="doc" title="File not available" text={error.text}><Pill label="Go back" icon="back" onPress={onBack} /></Empty>
        ) : error?.kind === "offline" ? (
          <Empty icon="offline" title="Can't reach this file" text="Check that your computer is awake and that Tailscale is on. The file opens once it's back."><Pill label="Try again" icon="refresh" onPress={retry} /></Empty>
        ) : (
          <Empty icon="alert" title="Couldn't open this file" text={error?.text}><Pill label="Try again" icon="refresh" onPress={retry} /></Empty>
        )}
      </ScrollView>
    );
  } else {
    content = (
      <Rise skip={cached} style={{ flex: 1 }}>
        {seen.read ? (
          <Pane on={!source} side={-1}>
            <OpenDocContext.Provider value={open}>
              <ReadingContext.Provider value={reading}>
                <FlatList
                  {...LIST}
                  ref={reader}
                  data={chunks}
                  keyExtractor={keyOf}
                  renderItem={renderCell}
                  contentContainerStyle={pad}
                  refreshControl={pull()}
                  onScroll={track("read")}
                  ListHeaderComponent={head}
                  ListFooterComponent={foot}
                  ListEmptyComponent={<Empty icon="doc" title="Nothing to show" text="This file has no readable content. Its source may say more."><Pill label="View source" icon="code" onPress={flip} /></Empty>}
                  onScrollToIndexFailed={(e) => {
                    reader.current?.scrollToOffset({ offset: e.averageItemLength * e.index, animated: false });
                    if (tries.current++ < 6) setTimeout(() => chunks[e.index] && reader.current?.scrollToIndex({ index: e.index, viewOffset: lead(chunks[e.index]), animated: false }), 120);
                  }}
                />
              </ReadingContext.Provider>
            </OpenDocContext.Provider>
          </Pane>
        ) : null}
        {seen.source ? (
          <Pane on={source} side={1}>
            <FlatList {...LIST} ref={raw} data={lines} keyExtractor={keyOf} renderItem={renderSource} contentContainerStyle={pad} refreshControl={pull()} onScroll={track("source")} ListHeaderComponent={head} ListFooterComponent={foot} />
          </Pane>
        ) : null}
        <Fade edge="top" />
        <View pointerEvents="none" style={s.track}><Animated.View style={[s.bar, bar]} /></View>
        {topShown ? (
          <Animated.View style={[{ position: "absolute", right: 16, bottom: insets.bottom + 12 }, topMove]} pointerEvents={far ? "auto" : "none"}>
            <RoundButton plain icon="up" label="Back to top" onPress={toTop} />
          </Animated.View>
        ) : null}
      </Rise>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      <Header
        path
        back={<BackButton onPress={onBack} to={backTo} />}
        title={name}
        sub={where}
        right={data && !empty ? (
          <Glass style={s.tools}>
            <Tool icon={source ? "book" : "code"} label={source ? "View formatted" : "View source"} on={source} onPress={flip} />
            <Tool icon={copied ? "check" : "copy"} label="Copy markdown" onPress={() => { copy(data.text, data.truncated ? "Copied the part shown" : "Markdown copied"); setCopied(true); }} />
            <Tool icon="share" label="Share" onPress={share} />
          </Glass>
        ) : null}
      />
      {data && error ? <Banner down text={error.kind === "offline" ? "Offline. Showing the copy you read earlier." : `Couldn't refresh. ${error.text}`} onRetry={retry} /> : null}
      <View style={{ flex: 1 }}>{content}</View>
    </View>
  );
}

const s = StyleSheet.create({
  column: { width: "100%", maxWidth: COLUMN, alignSelf: "center", paddingHorizontal: SIDE },
  tools: { flexDirection: "row", alignItems: "center", height: CONTROL, borderRadius: CONTROL / 2, paddingHorizontal: 4 },
  tool: { width: 38, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  facts: { flexShrink: 1, fontSize: 12.5, lineHeight: 17, color: C.muted, fontVariant: ["tabular-nums"] },
  cut: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, backgroundColor: alpha(C.warn, 0.1), borderWidth: 1, borderColor: alpha(C.warn, 0.22) },
  src: { fontFamily: mono, fontSize: 12.5, lineHeight: 19, color: C.soft },
  track: { position: "absolute", top: 0, left: 0, right: 0, height: 2 },
  bar: { flex: 1, backgroundColor: alpha(C.accentSoft, 0.7), transformOrigin: "left" },
});
