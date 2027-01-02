import { useCallback, useMemo, useRef, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Chip } from "../chat/Bits";
import { Holdable } from "../chat/MessageMenu";
import { LiveBlock, MessageRow } from "../chat/Messages";
import { ApprovalCard } from "../chat/Prompts";
import { useToast } from "../hooks/useAction";
import { useLinger } from "../hooks/useAnimate";
import { useClient, useClientState } from "../hooks/useClient";
import { motionReduced } from "../hooks/useMotion";
import { useRefresh } from "../hooks/useRefresh";
import { hashSeed } from "../protocol/normalize";
import { capital, clock } from "../lib/format";
import { memberDocs } from "../lib/docs";
import { plain } from "../lib/markdown";
import { fitLuminance, mix, tintOf } from "../lib/tint";
import { haptic } from "../platform/native";
import { Backdrop, Fade } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Breathing, Card, Empty, Glyph, Pill, RoleMark, Section, StopPill, T } from "../ui/controls";
import { DocScope, Preview } from "../ui/DocLinks";
import { BackButton, Header, RoundButton } from "../ui/Header";
import { Markdown } from "../ui/Markdown";
import { LinesSkeleton } from "../ui/Motion";
import { C, GUTTER, roleRgb } from "../ui/theme";
import { Elapsed, isActive, MEMBER_GLYPH, MEMBER_WORD } from "./Team";

export function MemberPage({ memberId, onBack, onSent }: { memberId: string; onBack: () => void; onSent: () => void }) {
  const client = useClient();
  const { member: view, chat: cv, hosts } = useClientState();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const { refreshing, refresh } = useRefresh(true);
  const [full, setFull] = useState(false);
  const [far, setFar] = useState(false);
  const list = useRef<ScrollViewInstance>(null);
  const send = useCallback((t: string) => {
    void client.send(t);
    toast("Sent to the captain");
    onSent();
  }, [client, toast, onSent]);
  const retry = () => client.openMember(memberId);
  const chat = cv?.chat;
  const m = chat?.members.find((x) => x.id === memberId) ?? view?.detail?.member;
  const goal = m?.goal ?? "";
  const long = useMemo(() => goal.length > 480 || goal.split("\n").length > 8, [goal]);
  const own = view?.detail?.messages;
  const feed = chat?.messages;
  const docs = useMemo(() => memberDocs(memberId, own ?? [], feed ?? []), [memberId, own, feed]);
  const host = hosts.find((h) => h.host.id === cv?.hostId);
  const down = host?.phase === "offline";
  const stale = useLinger(!!chat && cv?.phase === "stale", 1200);
  const back = <BackButton onPress={onBack} to={chat?.captain.name || undefined} />;

  // Older members aren't in the team list, so their page waits for the host.
  if (!m || !chat) {
    const error = view?.error || (cv?.phase === "error" ? cv.error : "");
    return (
      <View style={{ flex: 1, backgroundColor: C.canvas }}>
        <Header back={back} title="Team member" sub={chat?.captain.name} />
        {error || down ? (
          <View style={{ flex: 1, justifyContent: "center" }}>
            <Empty icon={down ? "offline" : "alert"} title={down ? `${host.host.name} is offline` : "Couldn't open this member"} text={down ? "Check that it's awake and that Tailscale is on." : error}>
              <Pill label="Try again" icon="refresh" busy={refreshing} onPress={() => (down ? void refresh() : retry())} />
            </Empty>
          </View>
        ) : (
          <View style={{ padding: GUTTER }}><LinesSkeleton label="Loading member" lines={6} /></View>
        )}
      </View>
    );
  }
  const tint = tintOf(chat.captain);
  const rgb = roleRgb(m.role);
  const asks = chat.approvals.filter((a) => a.member_id === m.id);
  const active = isActive(m);
  const tone = asks.length ? C.warn : m.status === "failed" ? C.err : undefined;
  const detail = view?.detail;
  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      <Header
        back={back}
        backdrop={<Backdrop a={fitLuminance(rgb, 0.16, 0.4)} b={mix(rgb, [52, 107, 241], 0.55)} seed={hashSeed(m.id)} wash={0.2} dots={0.28} fade={0.35} />}
        lead={
          <View>
            <RoleMark role={m.role} name={m.name} size={36} />
            {active ? <View style={[s.dot, { backgroundColor: asks.length ? C.warn : m.status === "queued" ? C.muted : C.accent }]} /> : null}
          </View>
        }
        title={m.name || "Team member"}
        sub={[capital(m.role), chat.captain.name].filter(Boolean).join(" · ")}
        right={active ? <StopPill name={m.name} onStop={() => client.stopWork(m.id)} /> : null}
      >
        <Card tone={tone} style={{ flexDirection: "row", gap: 9, alignItems: "flex-start", paddingVertical: 10, marginTop: 12 }}>
          <View style={{ paddingTop: 2 }}><Glyph state={asks.length ? "waiting" : MEMBER_GLYPH[m.status]} /></View>
          <View style={{ flex: 1 }}>
            {m.status === "working" && !asks.length ? (
              <Breathing style={s.status} lines={3}>{m.activity || "Working"}</Breathing>
            ) : (
              <T style={[s.status, tone ? { color: tone } : null]} numberOfLines={3}>{asks.length ? "Needs your approval" : active ? m.activity || MEMBER_WORD[m.status] : MEMBER_WORD[m.status]}</T>
            )}
            {!active && m.activity && m.activity !== MEMBER_WORD[m.status] ? <T style={s.sub} numberOfLines={3}>{plain(m.activity)}</T> : null}
            {m.started_at ? <T style={[s.sub, { color: C.muted }]}>{active ? "Since" : "Started"} {clock(m.started_at)}</T> : null}
          </View>
          <Elapsed m={m} />
        </Card>
      </Header>
      {down || stale ? <Banner down={down} text={down ? `${host.host.name} is offline. Showing what was last seen.` : cv?.error || "Catching up…"} onRetry={refresh} /> : null}
      <View style={{ flex: 1 }}>
        <ScrollView
          ref={list}
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: GUTTER, paddingTop: 8, paddingBottom: insets.bottom + 32 }}
          indicatorStyle="white"
          scrollEventThrottle={100}
          onScroll={(e) => {
            const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
            setFar(contentSize.height - contentOffset.y - layoutMeasurement.height > 500);
          }}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { void refresh(); retry(); }} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} />}
        >
          {asks.map((a) => <View key={a.id} style={{ marginBottom: 12 }}><ApprovalCard a={a} /></View>)}
          {goal ? (
            <View style={{ marginBottom: 14 }}>
              <Section title="Task" />
              <DocScope docs={docs}>
                <Holdable text={goal} who={m.name} at={m.started_at}>
                  {long && !full ? <T style={{ fontSize: 14, lineHeight: 20, color: C.soft }} numberOfLines={6}><Preview text={goal.slice(0, 1200)} /></T> : <Markdown text={goal} size={14} />}
                </Holdable>
              </DocScope>
              {long ? <View style={{ alignItems: "flex-start", marginLeft: -7, marginTop: 4 }}><Chip fold={full} label={full ? "Show less" : "Show full task"} onPress={() => { haptic.tap(); setFull(!full); }} /></View> : null}
            </View>
          ) : null}
          <Section title="Activity" />
          {!detail ? (
            view?.error ? <Empty icon="alert" title="Couldn't load activity" text={view.error}><Pill label="Try again" icon="refresh" onPress={retry} /></Empty> : <LinesSkeleton label="Loading activity" />
          ) : (
            <View style={{ marginTop: -10 }}>
              {detail.messages.map((msg, i) => {
                const p = detail.messages[i - 1];
                return <MessageRow key={msg.id || i} m={msg} tint={tint} flat grouped={!!p && p.role === msg.role && p.author === msg.author} onSend={send} />;
              })}
              {active ? <LiveBlock live={detail.live} /> : null}
              {!detail.messages.length && !(active && detail.live.running) ? <T style={[s.sub, { marginTop: 12, color: C.muted }]}>No activity yet.</T> : null}
            </View>
          )}
        </ScrollView>
        <Fade edge="top" />
        {far ? (
          <View style={{ position: "absolute", right: GUTTER, bottom: insets.bottom + 12 }}>
            <RoundButton plain icon="arrowDown" label="Scroll to latest" onPress={() => list.current?.scrollToEnd({ animated: !motionReduced() })} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  sub: { fontSize: 12.5, lineHeight: 17, color: C.dim },
  status: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  dot: { position: "absolute", right: -3, bottom: -3, width: 13, height: 13, borderRadius: 7, borderWidth: 2.5, borderColor: C.canvas },
});
