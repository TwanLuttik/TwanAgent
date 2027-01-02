import { memo, useMemo, useState } from "react";
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { BlurView } from "expo-blur";
import Animated, { Extrapolation, interpolate, useAnimatedScrollHandler, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { groupCaptains, needsYou, type Family } from "../client/captains";
import type { CaptainRef, HostPhase, HostView } from "../client/types";
import { shift, useLinger } from "../hooks/useAnimate";
import { useClient, useClientState } from "../hooks/useClient";
import { useDraft } from "../hooks/useDraft";
import { useNow } from "../hooks/useMotion";
import { useRefresh } from "../hooks/useRefresh";
import { ago, capital, count } from "../lib/format";
import { plain } from "../lib/markdown";
import { tintOf } from "../lib/tint";
import { haptic } from "../platform/native";
import { Avatar, Backdrop, CoverAvatars } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Breathing, Dot, Empty, Glyph, Pill, Press, Rise, RowPress, Section, T } from "../ui/controls";
import { Glass, hasGlass, RoundButton } from "../ui/Header";
import { Icon } from "../ui/Icon";
import { ListSkeleton } from "../ui/Motion";
import { alpha, C, GUTTER } from "../ui/theme";
import { ConnectionSheet } from "./ConnectionSheet";

const PHASE_COLOR: Record<HostPhase, string> = { online: C.ok, relayed: C.accentSoft, connecting: C.muted, offline: C.err };
const phaseText = (h: HostView) => (h.phase === "online" ? "Connected" : h.phase === "relayed" ? `Via ${h.via ?? "desktop"}` : h.phase === "connecting" ? "Connecting" : "Offline");

const Row = memo(function Row({ r, depth, host, named, now, onOpen }: { r: CaptainRef; depth: number; host?: HostView; named: boolean; now: number; onOpen: (r: CaptainRef) => void }) {
  const c = r.captain;
  const [draft] = useDraft(c.id);
  const urgent = needsYou(c);
  const working = c.status === "working" || (!urgent && c.status !== "error" && c.members_active > 0);
  const line = plain(c.status_text || c.preview) || (c.child_phase ? capital(c.child_phase === "active" ? "waiting" : c.child_phase) : working ? "Working" : "Idle");
  const away = host?.phase === "offline" || host?.phase === "connecting";
  const child = depth > 0;
  const indent = 12 + Math.min(depth, 3) * 26;
  const unsent = !urgent && !working ? draft.trim().replace(/\s+/g, " ") : "";
  return (
    <RowPress
      onPress={() => { haptic.tap(); onOpen(r); }}
      label={`${c.name || "Captain"}. ${line}${c.unread ? ". Unread" : ""}${away ? ". Offline" : ""}`}
      fill={urgent ? alpha(C.warn, 0.08) : undefined}
      style={[s.row, child && { paddingVertical: 10, paddingLeft: indent }]}
    >
      {child ? <View style={[s.elbow, { left: indent - 12 }]} /> : null}
      <View style={{ opacity: away ? 0.5 : 1 }}>
        {/* As in the desktop sidebar: captains always glisten, child captains only while working. */}
        <Avatar tint={tintOf(c)} seed={c.seed} size={child ? 26 : 38} moving={!away && (!child || (working && !urgent))} />
      </View>
      <View style={{ flex: 1, gap: 1, opacity: away ? 0.6 : 1 }}>
        <View style={s.line}>
          <T style={[s.name, child && { fontSize: 14.5, lineHeight: 20 }]} numberOfLines={1}>{c.name || "Captain"}</T>
          {c.unread ? <Dot color={C.accentSoft} /> : null}
          <View style={{ flex: 1 }} />
          <T style={s.meta}>{ago(c.updated_at, now)}</T>
        </View>
        <View style={s.line}>
          {working ? <Glyph state="active" size={13} /> : null}
          {working ? <Breathing style={[s.preview, { color: C.accentSoft }]} lines={1}>{line}</Breathing> : unsent ? (
            <T style={s.preview} numberOfLines={1}><T style={[s.preview, { color: C.err }]}>Draft: </T>{unsent}</T>
          ) : <T style={[s.preview, urgent && { color: C.warn }, c.status === "error" && !urgent && { color: C.err }, c.unread && !urgent && { color: C.soft }]} numberOfLines={1}>{line}</T>}
          {c.approvals > 0 ? <View style={s.badge}><T style={s.badgeText}>{c.approvals}</T></View> : c.members_active > 0 ? (
            <View style={[s.line, { gap: 3 }]}><Icon name="team" size={12} color={C.muted} /><T style={s.meta}>{c.members_active}</T></View>
          ) : null}
        </View>
        {host && named && !child ? (
          <View style={[s.line, { gap: 4, marginTop: 1 }]}>
            <Icon name={host.host.kind === "desktop" ? "desktop" : "server"} size={11} color={C.faint} />
            <T style={[s.meta, { color: C.faint, fontSize: 11.5, flexShrink: 1 }]} numberOfLines={1}>{host.host.name}{host.phase === "offline" ? " · Offline" : ""}{urgent && c.project ? ` · ${c.project}` : ""}</T>
          </View>
        ) : null}
      </View>
    </RowPress>
  );
});

function flatten(f: Family, depth = 0): { r: CaptainRef; depth: number }[] {
  return [{ r: f.ref, depth }, ...f.children.flatMap((k) => flatten(k, depth + 1))];
}

function Connection({ label, a11y, color, pulse, onPress }: { label: string; a11y: string; color: string; pulse: boolean; onPress: () => void }) {
  const body = (
    <Glass interactive style={s.conn}>
      <Dot color={color} pulse={pulse} />
      <T style={{ fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }} maxFontSizeMultiplier={1.2}>{label}</T>
    </Glass>
  );
  return hasGlass ? (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={a11y} hitSlop={6}>{body}</Pressable>
  ) : (
    <Press onPress={onPress} label={a11y}>{body}</Press>
  );
}

export function ListScreen({ onOpen, onLeft, onUsage, sheet = false }: { onOpen: (r: CaptainRef) => void; onLeft: (told: boolean) => void; onUsage: () => void; sheet?: boolean }) {
  const client = useClient();
  const state = useClientState();
  const insets = useSafeAreaInsets();
  const now = useNow(30000);
  const [open, setOpen] = useState(sheet);
  const { refreshing, refresh } = useRefresh();
  const groups = useMemo(() => groupCaptains(state.captains), [state.captains]);
  const hosts = useMemo(() => new Map(state.hosts.map((h) => [h.host.id, h])), [state.hosts]);
  const many = state.hosts.length > 1;
  const urgent = state.captains.filter((r) => needsYou(r.captain)).length;
  const working = state.captains.filter((r) => r.captain.status === "working").length;
  const lead = groups[0]?.families[0]?.ref.captain;
  const tint = tintOf(lead ?? "#346bf1");
  const up = state.hosts.filter((h) => h.phase === "online" || h.phase === "relayed").length;
  const down = state.hosts.length > 0 && state.hosts.every((h) => h.phase === "offline");
  const lost = useLinger(state.loaded && !up && state.hosts.length > 0, down ? 0 : 1500);
  const slow = useLinger(!state.loaded && !down, 8000);
  const summary = down && !state.loaded ? "Offline" : [urgent ? `${urgent} need${urgent === 1 ? "s" : ""} you` : "", working ? `${working} working` : ""].filter(Boolean).join(" · ") || (state.loaded ? "All quiet" : "Connecting…");
  const showSheet = () => {
    haptic.tap();
    setOpen(true);
  };
  const who = state.hosts[0]?.host.name ?? "your computer";

  const y = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    y.value = e.contentOffset.y;
  });
  const bar = useAnimatedStyle(() => ({ opacity: interpolate(y.value, [30, 64], [0, 1], Extrapolation.CLAMP) }));
  const wash = useAnimatedStyle(() => ({ opacity: interpolate(y.value, [0, 160], [1, 0.25], Extrapolation.CLAMP), transform: [{ translateY: Math.min(0, -y.value * 0.4) }] }));

  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      <Animated.View style={[{ position: "absolute", top: 0, left: 0, right: 0, height: insets.top + 150 }, wash]}>
        <Backdrop a={tint.a} b={tint.b} seed={lead?.seed ?? 7} fade={0.4} />
      </Animated.View>
      <CoverAvatars covered={open}>
      <Animated.ScrollView
        onScroll={onScroll}
        scrollEventThrottle={16}
        indicatorStyle="white"
        scrollIndicatorInsets={{ top: insets.top + 44 }}
        contentContainerStyle={{ paddingTop: insets.top + 10, paddingBottom: insets.bottom + 24, flexGrow: 1 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} progressViewOffset={insets.top} />}
      >
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: GUTTER, gap: 12 }}>
          <View style={{ flex: 1 }}>
            <T accessibilityRole="header" style={{ fontSize: 30, lineHeight: 36, fontWeight: "700", letterSpacing: -0.6 }} numberOfLines={1}>Captains</T>
            <T style={{ fontSize: 13.5, lineHeight: 19, color: C.dim }} numberOfLines={1}>{summary}</T>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <RoundButton icon="chart" label="Usage" hint="Shows spending, tokens, and plan limits" size={40} onPress={onUsage} />
            <Connection onPress={showSheet} a11y={`Connection. ${up} of ${state.hosts.length} hosts connected`} color={up ? C.ok : down ? C.err : C.muted} pulse={!up && !down} label={many ? `${up}/${state.hosts.length}` : up ? "Online" : down ? "Offline" : "Connecting"} />
          </View>
        </View>
        {many ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: GUTTER, gap: 6, paddingTop: 12, paddingBottom: 6 }}>
            {state.hosts.map((h) => (
              <Press key={h.host.id} onPress={showSheet} style={s.host} label={`${h.host.name}: ${phaseText(h)}`}>
                <Dot color={PHASE_COLOR[h.phase]} size={6} pulse={h.phase === "connecting"} />
                <T style={{ fontSize: 12.5, lineHeight: 16, color: h.phase === "offline" ? C.muted : C.soft, maxWidth: 180 }} numberOfLines={1}>{h.host.name}</T>
                {h.phase === "relayed" ? <Icon name="relay" size={13} color={C.accentSoft} /> : null}
              </Press>
            ))}
          </ScrollView>
        ) : null}
        {lost ? <Banner down={down} style={{ marginTop: 12, marginBottom: 0 }} text={down ? `Can't reach ${many ? "your hosts" : who}. Showing what was last seen.` : "Reconnecting…"} onRetry={() => { client.resume(); void refresh(); }} /> : null}
        <View style={{ paddingHorizontal: GUTTER, paddingTop: many ? 10 : 16, gap: 14 }}>
          {groups.map((g, gi) => (
            <Animated.View key={g.key} layout={shift}>
              <Rise delay={Math.min(gi, 5) * 35}>
                <Section title={g.title} count={g.families.length} />
                <View style={[s.cluster, g.key === "!urgent" && { borderColor: alpha(C.warn, 0.25) }]}>
                  {g.families.flatMap((f) => flatten(f)).map(({ r, depth }, i) => (
                    <View key={r.captain.id} style={i > 0 && depth === 0 ? { borderTopWidth: 1, borderColor: C.hair } : null}>
                      <Row r={r} depth={depth} host={hosts.get(r.hostId)} named={many} now={now} onOpen={onOpen} />
                    </View>
                  ))}
                </View>
              </Rise>
            </Animated.View>
          ))}
        </View>
        {!groups.length ? (
          state.loaded ? (
            <View style={s.middle}>
              <Empty icon="team" title="No captains yet" text="Create a captain in TwanAgent on your computer and it will show up here.">
                <Pill label="Refresh" icon="refresh" busy={refreshing} onPress={refresh} />
              </Empty>
            </View>
          ) : down ? (
            <View style={s.middle}>
              <Empty icon="offline" title={many ? "Can't reach your hosts" : `Can't reach ${who}`} text={`Check that Tailscale is on and that ${who} is awake with TwanAgent open. We'll keep trying.`}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 10 }}>
                  <Pill label="Try again" icon="refresh" tone="solid" busy={refreshing} onPress={refresh} />
                  <Pill label="Connection" onPress={showSheet} />
                </View>
              </Empty>
            </View>
          ) : (
            <View style={{ paddingHorizontal: GUTTER, gap: 20 }}>
              <ListSkeleton label={`Connecting to ${count(state.hosts.length, "host")}`} />
              {slow ? (
                <Rise style={{ alignItems: "center", gap: 12, paddingHorizontal: 24 }}>
                  <T style={{ color: C.muted, fontSize: 13.5, lineHeight: 19, textAlign: "center" }}>This is taking longer than usual. Check that Tailscale is on.</T>
                  <Pill label="Connection" onPress={showSheet} />
                </Rise>
              ) : null}
            </View>
          )
        ) : null}
      </Animated.ScrollView>
      </CoverAvatars>
      <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[s.top, { height: insets.top + 44, paddingTop: insets.top }, bar]}>
        {Platform.OS === "ios" ? <BlurView intensity={60} tint="systemChromeMaterialDark" style={StyleSheet.absoluteFill} /> : <View style={[StyleSheet.absoluteFill, { backgroundColor: "rgba(17,17,17,0.97)" }]} />}
        <T style={{ fontSize: 17, lineHeight: 22, fontWeight: "600" }} maxFontSizeMultiplier={1.2}>Captains</T>
      </Animated.View>
      <ConnectionSheet visible={open} onClose={() => setOpen(false)} onLeft={(told) => { setOpen(false); onLeft(told); }} />
    </View>
  );
}

const s = StyleSheet.create({
  top: { position: "absolute", top: 0, left: 0, right: 0, alignItems: "center", justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderColor: C.rail },
  middle: { flex: 1, justifyContent: "center" },
  conn: { flexDirection: "row", alignItems: "center", gap: 8, height: 40, paddingHorizontal: 15, borderRadius: 20 },
  host: { flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 12, borderRadius: 99, backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair },
  cluster: { borderRadius: 18, borderCurve: "continuous", overflow: "hidden", backgroundColor: C.fill, borderWidth: 1, borderColor: "transparent" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 12, minHeight: 56 },
  elbow: { position: "absolute", top: -6, height: 32, width: 8, borderLeftWidth: 1.5, borderBottomWidth: 1.5, borderColor: C.rail, borderBottomLeftRadius: 6 },
  line: { flexDirection: "row", alignItems: "center", gap: 6 },
  name: { fontSize: 16, lineHeight: 21, fontWeight: "600", flexShrink: 1 },
  preview: { flex: 1, fontSize: 14, lineHeight: 19, color: C.dim },
  meta: { fontSize: 12, lineHeight: 16, color: C.muted, fontVariant: ["tabular-nums"] },
  badge: { minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 5, backgroundColor: C.warn, alignItems: "center", justifyContent: "center" },
  badgeText: { fontSize: 12, lineHeight: 16, fontWeight: "700", color: "#1a1000" },
});
