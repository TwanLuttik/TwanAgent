import { memo, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { PlanBar, PlanSteps } from "../chat/Cards";
import type { ChatState } from "../client/chat-state";
import type { CaptainRef } from "../client/types";
import { useNow } from "../hooks/useMotion";
import { useRefresh } from "../hooks/useRefresh";
import { planDone } from "../lib/cards";
import { capital, span } from "../lib/format";
import { plain } from "../lib/markdown";
import { tintOf, type Tint } from "../lib/tint";
import type { Member, MemberStatus } from "../protocol/types";
import { Avatar } from "../ui/Avatar";
import { Breathing, Card, Empty, Glyph, Pill, Rise, RowPress, Section, T, type GlyphState } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { alpha, C, GUTTER } from "../ui/theme";

export const MEMBER_WORD: Record<MemberStatus, string> = { queued: "Queued", working: "Working", done: "Done", failed: "Failed", stopped: "Stopped" };
export const MEMBER_GLYPH: Record<MemberStatus, GlyphState> = { queued: "todo", working: "active", done: "done", failed: "failed", stopped: "stopped" };
export const isActive = (m: Member) => m.status === "working" || m.status === "queued";

export function Elapsed({ m }: { m: Member }) {
  const live = m.status === "working";
  const now = useNow(1000, live);
  if (!m.started_at || (!live && !m.ended_at)) return null;
  return <T style={s.time}>{span((m.ended_at ?? now) - m.started_at)}</T>;
}

const FEW = 8;

type Roster = Pick<ChatState, "members" | "approvals" | "plan">;

function Cluster({ members, chat, onMember, live }: { members: Member[]; chat: Roster; onMember: (id: string) => void; live?: boolean }) {
  const [all, setAll] = useState(false);
  const cut = !live && !all && members.length > FEW + 2;
  const shown = cut ? members.slice(0, FEW) : members;
  return (
    <View style={s.event}>
      <View style={[s.node, live && { backgroundColor: alpha(C.accent, 0.28) }]}>
        <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: live ? C.accent : C.node }} />
      </View>
      <View style={[s.rail, live && { backgroundColor: alpha(C.accent, 0.6) }]} />
      <T style={s.eventTitle}>{live ? "In progress" : "Finished"}</T>
      <View style={s.cluster}>
        {shown.map((m, i) => {
          const waiting = chat.approvals.some((a) => a.member_id === m.id);
          const line = waiting ? "Needs your approval" : plain(m.activity || m.goal) || MEMBER_WORD[m.status];
          return (
            <Rise key={m.id} once={`member:${m.id}`} delay={Math.min(i, 6) * 25} x={-8} from={0}>
              <RowPress onPress={() => onMember(m.id)} label={`${m.name}, ${m.role}. ${line}`} fill={waiting ? alpha(C.warn, 0.09) : undefined} style={[s.row, i > 0 && { borderTopWidth: 1, borderColor: C.hair }]}>
                <View style={{ paddingTop: 2 }}><Glyph state={waiting ? "waiting" : MEMBER_GLYPH[m.status]} /></View>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
                    <T style={s.name} numberOfLines={1}>{m.name}</T>
                    <T style={s.role} numberOfLines={1}>{capital(m.role)}</T>
                  </View>
                  {m.status === "working" && !waiting ? <Breathing style={s.line} lines={1}>{line}</Breathing> : <T style={[s.line, waiting && { color: C.warn }, m.status === "failed" && { color: C.err }]} numberOfLines={1}>{line}</T>}
                </View>
                <Elapsed m={m} />
                <Icon name="right" size={13} color={C.faint} />
              </RowPress>
            </Rise>
          );
        })}
      </View>
      {cut ? <View style={{ alignItems: "flex-start", marginTop: 10 }}><Pill label={`Show ${members.length - FEW} more`} onPress={() => setAll(true)} /></View> : null}
    </View>
  );
}

export const Team = memo(function Team({ chat, tint, kids, onMember, onCaptain }: { chat: Roster; tint: Tint; kids: CaptainRef[]; onMember: (id: string) => void; onCaptain: (r: CaptainRef) => void }) {
  const { refreshing, refresh } = useRefresh(true);
  const pull = <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} />;
  const asks = (m: Member) => chat.approvals.some((a) => a.member_id === m.id);
  const active = chat.members.filter(isActive).sort((a, b) => Number(asks(b)) - Number(asks(a)) || Number(b.status === "working") - Number(a.status === "working") || b.started_at - a.started_at);
  const done = chat.members.filter((m) => !isActive(m)).sort((a, b) => (b.ended_at ?? b.started_at) - (a.ended_at ?? a.started_at));
  const byName = (n: string) => {
    const id = chat.plan?.steps.find((x) => x.member === n)?.member_id;
    const m = chat.members.find((x) => x.id === id) ?? chat.members.find((x) => x.name === n);
    if (m) onMember(m.id);
  };
  if (!chat.plan && !chat.members.length && !kids.length)
    return <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }} refreshControl={pull}><Empty icon="team" title="No one is on the team yet" text="Ask the captain to send a scout, a builder, a tester, or a reviewer." /></ScrollView>;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: GUTTER, paddingBottom: 24 }} refreshControl={pull} indicatorStyle="white">
      {chat.plan ? (
        <View style={{ marginBottom: 16 }}>
          <Section title="Plan" count={`${planDone(chat.plan)} of ${chat.plan.steps.length}`} />
          <Card style={{ gap: 10 }}>
            <T style={{ fontWeight: "600" }}>{chat.plan.title}</T>
            <PlanBar plan={chat.plan} color={tint.mark} />
            <PlanSteps plan={chat.plan} onMember={byName} />
          </Card>
        </View>
      ) : null}
      {chat.members.length ? <Section title="Team" count={chat.members.length} /> : null}
      {active.length ? <Cluster members={active} chat={chat} onMember={onMember} live /> : null}
      {done.length ? <Cluster members={done} chat={chat} onMember={onMember} /> : null}
      {kids.length ? (
        <>
          <Section title="Child captains" count={kids.length} />
          <View style={[s.cluster, { marginTop: 0 }]}>
            {kids.map((k, i) => (
              <RowPress key={k.captain.id} onPress={() => onCaptain(k)} label={`Open ${k.captain.name}`} style={[s.row, i > 0 && { borderTopWidth: 1, borderColor: C.hair }]}>
                <Avatar tint={tintOf(k.captain)} seed={k.captain.seed} size={24} moving={!k.captain.approvals && k.captain.status !== "needs_you" && (k.captain.status === "working" || k.captain.members_active > 0)} />
                <View style={{ flex: 1 }}>
                  <T style={s.name} numberOfLines={1}>{k.captain.name}</T>
                  <T style={s.line} numberOfLines={1}>{plain(k.captain.status_text || k.captain.preview) || capital(k.captain.child_phase ?? "")}</T>
                </View>
                <Icon name="right" size={13} color={C.faint} />
              </RowPress>
            ))}
          </View>
        </>
      ) : null}
    </ScrollView>
  );
});

const s = StyleSheet.create({
  event: { paddingLeft: 26, paddingBottom: 16 },
  node: { position: "absolute", left: 0, top: 1, width: 17, height: 17, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  rail: { position: "absolute", left: 7.75, top: 22, bottom: 2, width: 1.5, borderRadius: 1, backgroundColor: C.rail },
  eventTitle: { fontSize: 13.5, lineHeight: 20, fontWeight: "600" },
  cluster: { marginTop: 8, borderRadius: 14, overflow: "hidden", backgroundColor: C.fill },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 12, minHeight: 56 },
  name: { fontSize: 14.5, lineHeight: 20, fontWeight: "600", flexShrink: 1 },
  role: { flexShrink: 2, fontSize: 12, lineHeight: 16, color: C.muted },
  line: { fontSize: 13, lineHeight: 18, color: C.dim },
  time: { fontSize: 12, lineHeight: 16, color: C.muted, fontVariant: ["tabular-nums"] },
});
