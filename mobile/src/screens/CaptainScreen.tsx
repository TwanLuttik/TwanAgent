import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Keyboard, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { Composer } from "../chat/Composer";
import { Feed } from "../chat/Feed";
import { ImageViewer, useOpenImages } from "../chat/Images";
import { MessageMenu } from "../chat/MessageMenu";
import { ModelChip, ModelPicker } from "../chat/ModelPicker";
import { needsYou } from "../client/captains";
import type { CaptainRef } from "../client/types";
import { leave, useLinger } from "../hooks/useAnimate";
import { useClient, useClientState } from "../hooks/useClient";
import type { DictationScope } from "../hooks/useDictation";
import type { FeedHandle } from "../hooks/useFeedScroll";
import { useKeyboard } from "../hooks/useKeyboard";
import { useModelSettings } from "../hooks/useModelSettings";
import { useRefresh } from "../hooks/useRefresh";
import { mayConfigure } from "../hooks/useSettings";
import { plain } from "../lib/markdown";
import { holdsChat } from "../lib/scoped-client";
import type { DictationPreview } from "../lib/stack";
import { css, tintOf } from "../lib/tint";
import type { Message } from "../protocol/types";
import { isActive, Team } from "../team/Team";
import { Avatar, Backdrop, CoverAvatars, Fade } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Dock, Empty, Pill, Press, Rise, StopPill, T } from "../ui/controls";
import { BackButton, Header, RoundButton } from "../ui/Header";
import { Icon } from "../ui/Icon";
import { KeyboardGap } from "../ui/KeyboardGap";
import { ChatSkeleton, Fold, Pane } from "../ui/Motion";
import { alpha, C, GUTTER } from "../ui/theme";

export type CaptainTab = "chat" | "team";
export type CaptainStart = { tab?: CaptainTab; picking?: boolean; image?: boolean; dictate?: DictationPreview };

type Props = CaptainStart & {
  target: CaptainRef;
  focused: boolean;
  /** Changes whenever something asks for the chat tab. */
  toChat?: number;
  warning?: string;
  onConfigure?: () => void;
  backTo?: string;
  onBack: () => void;
  onHome?: () => void;
  onOpen: (r: CaptainRef) => void;
  onMember: (id: string) => void;
  onLock?: (locked: boolean) => void;
};

export function CaptainScreen(p: Props) {
  return (
    <ImageViewer>
      <MessageMenu draft={p.target.captain.id}>
        <Screen {...p} />
      </MessageMenu>
    </ImageViewer>
  );
}

/** Opens the newest picture, for demo screenshots. */
function FirstImage({ messages }: { messages: Message[] }) {
  const open = useOpenImages();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    const list = messages.flatMap((m) => m.images ?? (m.feed?.kind === "team" ? m.feed.runs.flatMap((r) => r.images) : [])).filter((i) => !i.file);
    if (!list.length) return;
    done.current = true;
    open(list, list.length - 1);
  }, [messages, open]);
  return null;
}

/** What couldn't be saved while creating this captain. */
function Created({ text, onFix, onClose }: { text: string; onFix?: () => void; onClose: () => void }) {
  return (
    <Animated.View exiting={leave} style={{ marginHorizontal: GUTTER, marginBottom: 6 }}>
      <Rise from={-6} style={s.warning}>
        <View style={{ paddingTop: 1 }}><Icon name="alert" size={15} color={C.warn} /></View>
        <View style={{ flex: 1, gap: 6 }} accessibilityLiveRegion="polite">
          <T style={{ fontSize: 13, lineHeight: 18, color: C.soft }}>{/created/i.test(text) ? text : `Created, but not everything was saved. ${text}`}</T>
          {onFix ? <Press onPress={onFix} label="Open settings" outer={{ alignSelf: "flex-start" }} slop={8}><T style={{ fontSize: 13, lineHeight: 18, fontWeight: "600", color: C.warn }}>Open settings</T></Press> : null}
        </View>
        <Press onPress={onClose} label="Dismiss" slop={12}><Icon name="close" size={14} color={C.dim} /></Press>
      </Rise>
    </Animated.View>
  );
}

function Screen({ target, tab: initialTab = "chat", picking: initialPicking = false, image, dictate, focused, toChat, warning, backTo, onBack, onHome, onOpen, onMember, onConfigure, onLock }: Props) {
  const [warned, setWarned] = useState(warning ?? "");
  const client = useClient();
  const state = useClientState();
  const keyboard = useKeyboard() && focused;
  const { refreshing, refresh } = useRefresh(true);
  const [tab, setTab] = useState<CaptainTab>(initialTab);
  const [seen, setSeen] = useState<Record<CaptainTab, boolean>>({ chat: initialTab === "chat", team: initialTab === "team" });
  const [picking, setPicking] = useState(initialPicking);
  const [room, setRoom] = useState(400);
  const feed = useRef<FeedHandle | null>(null);

  const go = useCallback((t: CaptainTab) => {
    setPicking(false);
    if (t !== "chat") Keyboard.dismiss();
    setTab(t);
    setSeen((v) => (v[t] ? v : { ...v, [t]: true }));
  }, []);
  useEffect(() => {
    if (toChat) go("chat");
  }, [toChat, go]);

  useEffect(() => {
    onLock?.(picking);
    if (!picking || !focused) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setPicking(false);
      return true;
    });
    return () => sub.remove();
  }, [picking, focused, onLock]);

  const id = target.captain.id;
  const listed = state.captains.find((r) => r.captain.id === id);
  const hostId = listed?.hostId ?? target.hostId;
  const view = state.chat?.captainId === id ? state.chat : null;
  const chat = view?.chat ?? null;
  const captain = (view?.phase === "live" ? chat?.captain : listed?.captain) ?? chat?.captain ?? target.captain;
  const tint = tintOf(captain);
  const host = state.hosts.find((h) => h.host.id === hostId);
  const kids = useMemo(() => state.captains.filter((r) => r.captain.parent_id === id && r.captain.child_phase !== "closed"), [state.captains, id]);
  const others = backTo ? 0 : state.captains.filter((r) => r.captain.id !== id && needsYou(r.captain)).length;
  const working = chat ? chat.members.filter(isActive).length : captain.members_active;
  const busy = !!chat?.live.running || working > 0;
  const down = host?.phase === "offline";
  const offline = down || host?.phase === "connecting";
  const late = useLinger(!!chat && (offline || view?.phase === "stale"), down ? 0 : 1200);
  const slow = useLinger(!chat && host?.phase === "connecting", 6000);
  const name = captain.name.trim() || "Captain";
  const sub = plain(captain.status_text) || [captain.project, host?.host.name].filter(Boolean).join(" · ");
  const models = useModelSettings(`${hostId}/${id}`, chat?.model, view?.phase === "live");
  const chip = tab === "chat" && chat ? models : null;

  const members = chat?.members;
  const approvals = chat?.approvals;
  const plan = chat?.plan ?? null;
  const team = useMemo(() => (members && approvals ? { members, approvals, plan } : null), [members, approvals, plan]);

  const send = useCallback((t: string) => {
    setPicking(false);
    void client.send(t);
    feed.current?.toBottom();
  }, [client]);
  const stop = useCallback(() => client.stopWork(), [client]);
  const closePicker = useCallback(() => setPicking(false), []);
  const here = useRef(focused);
  here.current = focused;
  const voice = useMemo<DictationScope>(() => ({
    active: focused,
    preview: dictate,
    canSend: () => here.current && holdsChat(client) && client.getState().chat?.captainId === id,
    context: () => {
      const now = client.getState();
      const open = now.chat?.captainId === id ? now.chat.chat : null;
      const me = open?.captain ?? now.captains.find((r) => r.captain.id === id)?.captain;
      return {
        names: [me?.name ?? "", ...now.captains.map((r) => r.captain.name)].filter(Boolean),
        project: me?.project ?? "",
        text: (open?.messages ?? []).slice(-30).map((m) => m.text).join("\n"),
      };
    },
  }), [client, id, focused, dictate]);

  const dock = chat ? (
    <Dock<CaptainTab>
      compact={!!chip}
      value={tab}
      onChange={go}
      tabs={[
        { id: "chat", label: "Chat", icon: "chat", dot: chat.choice || chat.approvals.some((a) => !a.member_id) ? C.warn : undefined },
        { id: "team", label: "Team", icon: "team", badge: working ? String(working) : undefined, dot: chat.approvals.some((a) => a.member_id) ? C.warn : working ? C.accent : undefined },
      ]}
    />
  ) : null;

  const failed = view?.phase === "error" || down || slow;
  // Hosts known to be too old keep the header as it was.
  const configure = onConfigure && client.settings && mayConfigure(host) ? onConfigure : undefined;
  const stopping = tab === "team" && busy;

  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      {image && chat ? <FirstImage messages={chat.messages} /> : null}
      <Header
        back={<BackButton onPress={onBack} onLongPress={onHome} to={backTo ?? "captains"} badge={others} />}
        backdrop={<Backdrop a={tint.a} b={tint.b} seed={captain.seed} fade={0.55} />}
        lead={<Avatar tint={tint} seed={captain.seed} size={36} moving={busy || (!chat && captain.status === "working")} glow />}
        title={name}
        sub={sub}
        subColor={captain.status === "needs_you" ? C.warn : captain.status === "error" ? C.err : undefined}
        onTitle={configure}
        chevron={stopping}
        titleHint={configure ? `Opens ${name}'s settings` : undefined}
        right={stopping ? <StopPill label="Stop all" name={name} edge={css(tint.markRgb, 0.28)} onStop={stop} /> : configure ? <RoundButton icon="sliders" label={`${name} settings`} size={40} onPress={configure} /> : null}
      />

      {warned ? <Created text={warned} onFix={configure && (() => { setWarned(""); configure(); })} onClose={() => setWarned("")} /> : null}

      {late ? <Banner down={down} text={down ? `${host.host.name} is offline` : offline ? `Reconnecting to ${host?.host.name}…` : view?.error || "Catching up…"} onRetry={refresh} /> : null}

      <View style={{ flex: 1 }} onLayout={(e) => setRoom(e.nativeEvent.layout.height - 8)}>
        {!chat || !view || !team ? (
          failed ? (
            <View style={{ flex: 1, justifyContent: "center" }}>
              <Empty icon={offline ? "offline" : "alert"} title={down ? `${host.host.name} is offline` : offline ? `Still connecting to ${host?.host.name}` : "Couldn't open this captain"} text={offline ? "Check that it's awake and that Tailscale is on. This will reconnect by itself." : view?.error}>
                <Pill label="Try again" icon="refresh" busy={refreshing} onPress={() => (offline ? void refresh() : (client.close(), client.open(hostId, id)))} />
              </Empty>
            </View>
          ) : (
            <ChatSkeleton />
          )
        ) : (
          <>
            {seen.chat ? (
              <Pane on={tab === "chat"} side={-1}>
                <CoverAvatars covered={tab !== "chat" || picking}>
                  <Feed view={view} tint={tint} onMember={onMember} captains={state.captains} onCaptain={onOpen} handle={feed} />
                </CoverAvatars>
              </Pane>
            ) : null}
            {seen.team ? (
              <Pane on={tab === "team"} side={1}>
                <CoverAvatars covered={tab !== "team"}>
                  <Team chat={team} tint={tint} kids={kids} onMember={onMember} onCaptain={onOpen} />
                </CoverAvatars>
              </Pane>
            ) : null}
          </>
        )}
        <Fade edge="top" />
        <Fade edge="bottom" />
        {chip ? <ModelPicker controls={chip} open={picking} running={!!chat?.live.running} room={room} onClose={closePicker} /> : null}
      </View>

      <View style={{ paddingHorizontal: 10, paddingTop: 6, gap: 8 }}>
        {chip ? (
          <View style={s.bar}>
            {dock}
            <ModelChip
              controls={chip}
              open={picking}
              onPress={() => {
                if (!picking) {
                  chip.clearError();
                  chip.reload();
                }
                setPicking(!picking);
              }}
            />
          </View>
        ) : chat ? (
          <Fold open={!keyboard} gap={8} style={{ alignItems: "center" }}>{dock}</Fold>
        ) : null}
        {tab === "chat" && chat ? <Composer key={id} id={id} name={name} tint={tint} voice={voice} running={busy} queues={chat.live.running} offline={down} onSend={send} onStop={stop} onFocus={closePicker} /> : null}
      </View>
      <KeyboardGap active={focused && tab === "chat"} />
    </View>
  );
}

const s = StyleSheet.create({
  warning: { flexDirection: "row", alignItems: "flex-start", gap: 9, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, backgroundColor: alpha(C.warn, 0.12), borderColor: alpha(C.warn, 0.25) },
  bar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
});
