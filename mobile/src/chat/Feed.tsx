import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ActivityIndicator, FlatList, Keyboard, Pressable, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import type { CaptainRef, ChatView, PendingSend } from "../client/types";
import { useFollow, usePresence } from "../hooks/useAnimate";
import { useClient } from "../hooks/useClient";
import { useFeedScroll, type FeedHandle } from "../hooks/useFeedScroll";
import { isFeed, latestRuns, layout, type Slot } from "../lib/feed";
import { dayLabel, sameDay } from "../lib/format";
import type { Tint } from "../lib/tint";
import { haptic } from "../platform/native";
import type { Message } from "../protocol/types";
import { AvatarWelcome } from "../ui/Avatar";
import { Pill, Rise, Section, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { C, GUTTER, ink } from "../ui/theme";
import { Actions, Now, type FeedActions, type FeedNow } from "./Bits";
import { LiveBlock, MessageRow, PendingRow } from "./Messages";
import { ApprovalCard, ChoiceCard } from "./Prompts";
import { FeedRow, Mark, Replies, Working } from "./Rows";

type Item = { m: Message; grouped: boolean; day: string; last: boolean };

type Props = { view: ChatView; tint: Tint; onMember: (id: string) => void; captains: CaptainRef[]; onCaptain: (r: CaptainRef) => void; handle?: RefObject<FeedHandle | null> };

const LIST = {
  inverted: true,
  style: { flex: 1 },
  contentContainerStyle: { paddingHorizontal: GUTTER, paddingVertical: 14 },
  keyboardDismissMode: "interactive",
  keyboardShouldPersistTaps: "handled",
  onEndReachedThreshold: 0.8,
  initialNumToRender: 12,
  maxToRenderPerBatch: 8,
  updateCellsBatchingPeriod: 40,
  windowSize: 9,
  indicatorStyle: "white",
} as const;

const keyOf = (it: { m: Message }, i: number) => it.m.id || String(i);

export function Feed(p: Props) {
  const chat = p.view.chat!;
  const modern = useMemo(() => isFeed(chat.messages), [chat.messages]);
  return modern || (!chat.messages.length && chat.live.activity) ? <CaptainFeed {...p} /> : <PlainFeed {...p} />;
}

/** Ids of what arrived while the chat is open. Each eases in once. */
function useFresh(messages: Message[]) {
  const [known] = useState(() => new Set(messages.map((m) => m.id)));
  const fresh = useRef(new Set<string>());
  const seen = useRef(messages);
  if (seen.current !== messages) {
    const added = messages.slice(-4).filter((m) => !known.has(m.id));
    if (added.length <= 3) for (const m of added) fresh.current.add(m.id);
    for (const m of messages) known.add(m.id);
    seen.current = messages;
  }
  return fresh.current;
}

/** Keeps its wrapper after the entrance, so the row inside never remounts. */
function Arrive({ id, fresh, children }: { id: string; fresh: Set<string>; children: ReactNode }) {
  const [play] = useState(() => fresh.has(id));
  useEffect(() => {
    fresh.delete(id);
  }, [fresh, id]);
  return play ? <Rise from={12}>{children}</Rise> : <>{children}</>;
}

function ToBottom({ show, missed, urgent, onPress }: { show: boolean; missed: boolean; urgent: boolean; onPress: () => void }) {
  const mounted = usePresence(show, 180);
  const v = useFollow(show ? 1 : 0, 180, true);
  const move = useAnimatedStyle(() => ({ opacity: Math.min(1, Math.max(0, v.value)), transform: [{ translateY: (1 - v.value) * 12 }, { scale: 0.85 + 0.15 * v.value }] }));
  if (!mounted) return null;
  const label = urgent ? "Needs you" : missed ? "New messages" : "";
  return (
    <Animated.View style={[s.jumpWrap, move]} pointerEvents={show ? "box-none" : "none"}>
      <Pressable
        onPress={() => {
          haptic.tap();
          onPress();
        }}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={label ? `${label}. Scroll to latest` : "Scroll to latest"}
        style={({ pressed }) => [s.jump, label ? { paddingHorizontal: 14 } : null, urgent && { backgroundColor: C.warn, borderColor: C.warn }, pressed && { opacity: 0.75 }]}
      >
        <Icon name="arrowDown" size={17} weight={2.3} color={urgent ? "#1a1000" : C.ink} />
        {label ? <T style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "600", color: urgent ? "#1a1000" : C.ink }}>{label}</T> : null}
      </Pressable>
    </Animated.View>
  );
}

function Older({ paging, onPress }: { paging: boolean; onPress: () => void }) {
  return <View style={{ alignItems: "center", justifyContent: "center", minHeight: 52 }}>{paging ? <ActivityIndicator color={C.muted} accessibilityLabel="Loading earlier messages" /> : <Pill label="Earlier messages" icon="up" onPress={onPress} />}</View>;
}

function Echoes({ view, tint, queued }: { view: ChatView; tint: Tint; queued: boolean }) {
  const client = useClient();
  return view.pending
    .filter((p: PendingSend) => (p.state === "queued") === queued)
    .map((p) => <PendingRow key={p.client_id} p={p} tint={tint} draft={view.captainId} onRetry={() => client.retrySend(p.client_id)} onDrop={() => client.dropSend(p.client_id)} />);
}

const Cell = memo(function Cell({ item, tint, fresh }: { item: Slot; tint: Tint; fresh: Set<string> }) {
  const { m } = item;
  const row = (
    <View>
      {item.mark ? <Mark at={item.mark} /> : null}
      {m.feed ? <FeedRow m={m} prev={item.prev} next={item.next} /> : <MessageRow m={m} tint={tint} grouped={false} />}
    </View>
  );
  return <Arrive id={m.id} fresh={m.role === "user" ? NONE : fresh}>{row}</Arrive>;
});
const NONE = new Set<string>();

/** The desktop captain chat, laid out by the host. */
function CaptainFeed({ view, tint, onMember, captains, onCaptain, handle }: Props) {
  const client = useClient();
  const chat = view.chat!;
  const busy = chat.live.running;
  const { messages, approvals, choice, members } = chat;
  const l = useMemo(() => layout(messages, { busy, approvals, choice }), [messages, busy, approvals, choice]);
  const items = useMemo(() => l.slots.slice().reverse(), [l]);
  const scroll = useFeedScroll<Slot>(items[0]?.m.id ?? "", handle);
  const { list } = scroll;
  const runs = useMemo(() => latestRuns(messages), [messages]);
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const now = useMemo<FeedNow>(() => ({ members: byId, approvals, busy, choice, runs }), [byId, approvals, busy, choice, runs]);
  const asking = !!choice;
  const name = chat.captain.name || "Captain";
  const actions = useMemo<FeedActions>(() => ({
    tint,
    captain: name,
    send: asking ? undefined : (t) => void client.send(t),
    openMember: onMember,
    find: (id, n) => (id ? captains.find((r) => r.captain.id === id) : n ? captains.find((r) => r.captain.name.trim().toLowerCase() === n.trim().toLowerCase()) : undefined),
    openCaptain: onCaptain,
  }), [tint, name, asking, client, onMember, captains, onCaptain]);

  const fresh = useFresh(messages);
  const renderItem = useCallback(({ item }: { item: Slot }) => <Cell item={item} tint={tint} fresh={fresh} />, [tint, fresh]);

  const older = () => void client.loadOlder();
  const loose = approvals.filter((a) => !l.housed.has(a.id));
  // A prompt inside a card further up can be out of sight.
  const above = (id: string) => items.findIndex((x) => x.m.id === id);
  const hidden = [...l.housed.values(), l.asking].filter(Boolean).map(above).filter((i) => i > 1).sort((a, b) => a - b)[0];
  const held = approvals.some((a) => !a.member_id);
  const waiting = loose.length > 0 || (!!choice && !l.asking) || [...l.housed.values(), l.asking].some((id) => !!id && above(id) <= 1);

  return (
    <Actions.Provider value={actions}>
      <Now.Provider value={now}>
        <View style={{ flex: 1 }}>
          <FlatList
            {...LIST}
            {...scroll.props}
            ref={list}
            data={items}
            keyExtractor={keyOf}
            onEndReached={() => scroll.dragged.current && chat.hasMore && !view.paging && older()}
            onScrollToIndexFailed={(e) => list.current?.scrollToOffset({ offset: e.averageItemLength * e.index, animated: true })}
            renderItem={renderItem}
            ListFooterComponent={chat.hasMore ? <Older paging={view.paging} onPress={older} /> : undefined}
            ListHeaderComponent={
              <View>
                {!view.pending.length && !choice ? <Replies key={messages[messages.length - 1]?.id} replies={l.replies} /> : null}
                <Echoes view={view} tint={tint} queued={false} />
                {loose.length || (choice && !l.asking) ? (
                  <View style={{ gap: 10, marginTop: 14 }}>
                    {loose.map((a) => <ApprovalCard key={a.id} a={a} />)}
                    {choice && !l.asking ? <ChoiceCard key={choice.id} c={choice} /> : null}
                  </View>
                ) : null}
                {busy && !held ? <Working live={chat.live} steps={l.trailing} seed={chat.captain.seed} /> : null}
                <Echoes view={view} tint={tint} queued />
                {hidden !== undefined ? (
                  <View style={{ alignItems: "center", marginTop: 12 }}>
                    <Pill icon="up" label={l.housed.size ? "Approval waiting above" : "Question waiting above"} onPress={() => list.current?.scrollToIndex({ index: hidden, viewPosition: 0.5 })} />
                  </View>
                ) : null}
              </View>
            }
          />
          <ToBottom show={scroll.away} missed={scroll.missed} urgent={waiting} onPress={scroll.toBottom} />
        </View>
      </Now.Provider>
    </Actions.Provider>
  );
}

/** Hosts from before the feed. */
function PlainFeed({ view, tint, onMember, handle }: Props) {
  const client = useClient();
  const chat = view.chat!;
  const asked = chat.choice?.question.trim() ?? "";
  const items = useMemo(() => {
    let ms = chat.messages;
    // The choice card below already asks it.
    const tail = ms[ms.length - 1];
    if (asked && tail?.role === "captain" && tail.text.trim() === asked) {
      ms = tail.tools ? [...ms.slice(0, -1), { ...tail, text: "" }] : ms.slice(0, -1);
    }
    return ms
      .map((m, i): Item => {
        const p = ms[i - 1];
        const newDay = !!m.at && (!p || !sameDay(p.at, m.at));
        return { m, day: newDay ? dayLabel(m.at) : "", grouped: !!p && !newDay && p.role === m.role && p.author === m.author && m.at - p.at < 600000, last: i === ms.length - 1 };
      })
      .reverse();
  }, [chat.messages, asked]);
  const scroll = useFeedScroll<Item>(items[0]?.m.id ?? "", handle);
  const fresh = useFresh(chat.messages);
  const members = useMemo(() => new Map(chat.members.map((m) => [m.name, m])), [chat.members]);
  const send = useCallback((t: string) => void client.send(t), [client]);
  const author = useCallback((n: string) => {
    const m = members.get(n);
    if (m) onMember(m.id);
  }, [members, onMember]);
  const older = () => void client.loadOlder();
  const quiet = !chat.live.running && !chat.choice && !view.pending.length;
  const first = chat.hasMore ? undefined : chat.messages[0];

  const renderItem = useCallback(({ item }: { item: Item }) => {
    const mem = item.m.role === "member" ? members.get(item.m.author) : undefined;
    return (
      <Arrive id={item.m.id} fresh={item.m.role === "user" ? NONE : fresh}>
        <View>
          {item.day && !(item.day === "Today" && item.m === first) ? <View style={{ marginTop: 14, marginBottom: -8 }}><Section title={item.day} /></View> : null}
          <MessageRow m={item.m} tint={tint} grouped={item.grouped} role={mem?.role} onSend={send} suggest={item.last && quiet} onAuthor={mem ? author : undefined} />
        </View>
      </Arrive>
    );
  }, [members, fresh, first, tint, send, quiet, author]);

  if (!items.length && !chat.live.running && !view.pending.length && !chat.approvals.length && !chat.choice)
    return (
      <Pressable style={{ flex: 1 }} onPress={Keyboard.dismiss} accessible={false}>
        <AvatarWelcome tint={tint} seed={chat.captain.seed} title={`Say hello to ${chat.captain.name || "your captain"}`} text="Ask for something and follow the work here." />
      </Pressable>
    );

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        {...LIST}
        {...scroll.props}
        ref={scroll.list}
        data={items}
        keyExtractor={keyOf}
        onEndReached={() => scroll.dragged.current && chat.hasMore && !view.paging && older()}
        renderItem={renderItem}
        ListFooterComponent={chat.hasMore ? <Older paging={view.paging} onPress={older} /> : undefined}
        ListHeaderComponent={
          <View>
            <Echoes view={view} tint={tint} queued={false} />
            <LiveBlock live={chat.live} />
            <Echoes view={view} tint={tint} queued />
            {chat.approvals.length || chat.choice ? (
              <View style={{ gap: 10, marginTop: 16 }}>
                {chat.approvals.map((a) => <ApprovalCard key={a.id} a={a} />)}
                {chat.choice ? <ChoiceCard key={chat.choice.id} c={chat.choice} /> : null}
              </View>
            ) : null}
          </View>
        }
      />
      <ToBottom show={scroll.away} missed={scroll.missed} urgent={chat.approvals.length > 0 || !!chat.choice} onPress={scroll.toBottom} />
    </View>
  );
}

const s = StyleSheet.create({
  jumpWrap: { position: "absolute", right: GUTTER, bottom: 10 },
  jump: { minWidth: 40, height: 40, borderRadius: 20, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, backgroundColor: "#262626", borderWidth: 1, borderColor: ink(0.14), boxShadow: "0 6px 18px rgba(0,0,0,0.6)" },
});
