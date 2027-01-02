import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshControl, ScrollView, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { UsageKind, UsageSlot } from "../client/usage";
import { useLinger } from "../hooks/useAnimate";
import { useNow } from "../hooks/useMotion";
import { useUsage, useUsageChoice } from "../hooks/useUsage";
import { accountViews, headline } from "../lib/forecast";
import type { UsageParams, UsageTab } from "../lib/stack";
import { since, takenAt } from "../lib/usage";
import { Fade } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Dock, Empty, Pill, Rise } from "../ui/controls";
import { BackButton, Header } from "../ui/Header";
import { Bone, Pane, Shimmer } from "../ui/Motion";
import { C, GUTTER } from "../ui/theme";
import { History } from "../usage/History";
import { Limits, LimitsPeek } from "../usage/Limits";
import { Panel } from "../usage/parts";

const KIND: Record<UsageTab, UsageKind> = { history: "history", limits: "accounts" };
const BARS = [0.4, 0.7, 0.5, 0.9, 0.6, 0.3, 0.55, 0.8, 0.45, 0.65, 0.35, 0.75, 0.5, 0.6];

function Skeleton({ tab }: { tab: UsageTab }) {
  if (tab === "limits")
    return (
      <Shimmer label="Loading plan limits" style={{ gap: 12 }}>
        <Bone w="100%" h={68} r={16} />
        {[2, 1, 2].map((n, i) => (
          <Panel key={i} style={{ gap: 16 }}>
            <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}><Bone w={32} h={32} r={10} /><Bone w="36%" h={13} /></View>
            {Array.from({ length: n }, (_, j) => <View key={j} style={{ gap: 10 }}><Bone w="24%" /><Bone w="100%" h={7} /><Bone w="52%" h={9} /></View>)}
          </Panel>
        ))}
      </Shimmer>
    );
  return (
    <Shimmer label="Loading usage" style={{ gap: 20 }}>
      <Bone w="100%" h={34} r={11} />
      <View style={{ gap: 10 }}><Bone w="40%" h={34} r={8} /><Bone w="55%" /></View>
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 6, height: 150, marginTop: 20 }}>
        {BARS.map((b, i) => <View key={i} style={{ flex: 1 }}><Bone w="100%" h={150 * b} r={3} /></View>)}
      </View>
      <Bone w="100%" h={62} r={16} />
      <Bone w="100%" h={130} r={16} />
    </Shimmer>
  );
}

export function UsageScreen({ onBack, ...start }: UsageParams & { onBack: () => void }) {
  const insets = useSafeAreaInsets();
  const { usage, support, desk, online, refreshing, refresh } = useUsage();
  const [choice, pick] = useUsageChoice(start);
  const now = useNow(30000);
  const [seen, setSeen] = useState({ history: choice.tab === "history", limits: choice.tab === "limits" });
  const go = useCallback((tab: UsageTab) => {
    setSeen((s) => (s[tab] ? s : { ...s, [tab]: true }));
    pick({ tab });
  }, [pick]);
  const toLimits = useCallback(() => go("limits"), [go]);

  const who = desk?.host.name || "your computer";
  const down = !desk || desk.phase === "offline";
  const away = useLinger(!online, 1500);

  const { accounts, history } = usage;
  const read = takenAt(accounts.data?.fetched_at, accounts.savedAt);
  const made = takenAt(history.data?.generated_at, history.savedAt);
  const views = useMemo(() => (accounts.data ? accountViews(accounts.data.accounts, now, read) : []), [accounts.data, now, read]);
  const head = useMemo(() => headline(views, now), [views, now]);
  const peek = useMemo(() => <LimitsPeek views={views} onOpen={toLimits} />, [views, toLimits]);

  const slot: UsageSlot<unknown> = usage[KIND[choice.tab]];
  const at = choice.tab === "history" ? made : read;
  const old = support === "unsupported";
  const sub = old ? who : slot.loading && slot.data ? "Updating…" : slot.data ? `Updated ${since(at, now)}` : slot.loading ? "Loading…" : !online && !down ? "Connecting…" : who;
  const pull = () => <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} />;
  const retry = <Pill label="Try again" icon="refresh" busy={refreshing} onPress={refresh} />;

  const scroller = useRef<ScrollViewInstance>(null);
  const jumped = useRef(!start.end);

  const page = (tab: UsageTab, body: ReactNode) => {
    const held = usage[KIND[tab]];
    let content = body;
    let centered = false;
    if (!held.data) {
      if (!online && (down || away)) {
        centered = true;
        content = <Empty icon="offline" title={down ? `${who} is offline` : `Still connecting to ${who}`} text="Usage loads once your computer is reachable. After that it stays on this phone.">{retry}</Empty>;
      } else if (held.error && !held.loading) {
        centered = true;
        content = <Empty icon="alert" title="Couldn't load usage" text={held.error}>{retry}</Empty>;
      } else content = <Skeleton tab={tab} />;
    }
    return (
      <ScrollView
        ref={tab === (start.tab ?? "history") ? scroller : undefined}
        onContentSizeChange={tab === (start.tab ?? "history") && held.data ? () => {
          if (jumped.current) return;
          setTimeout(() => {
            jumped.current = true;
            scroller.current?.scrollToEnd({ animated: false });
          }, 300);
        } : undefined}
        style={{ flex: 1 }}
        indicatorStyle="white"
        refreshControl={pull()}
        contentContainerStyle={{ flexGrow: 1, padding: GUTTER, paddingTop: 10, paddingBottom: 28, justifyContent: centered ? "center" : "flex-start" }}
      >
        {content}
      </ScrollView>
    );
  };

  const trouble = !old && slot.data ? (away ? (down ? `${who} is offline. Showing saved usage.` : `Reconnecting to ${who}…`) : online && slot.error ? `Couldn't update. ${slot.error}` : "") : "";

  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      <Header back={<BackButton onPress={onBack} to="captains" />} title="Usage" sub={sub} />
      {trouble ? <Banner down={down || online} text={trouble} onRetry={refresh} /> : null}
      {old ? (
        <ScrollView style={{ flex: 1 }} refreshControl={pull()} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: insets.bottom + 40 }}>
          <Empty icon="desktop" title="Update TwanAgent on your computer" text={`This version of TwanAgent on ${who} can't share usage with your phone yet. Update it and usage shows up here.`} />
        </ScrollView>
      ) : (
        <>
          <View style={{ flex: 1 }}>
            {seen.history ? (
              <Pane on={choice.tab === "history"} side={-1}>
                {page("history", history.data ? <Rise><History history={history.data} range={choice.range} metric={choice.metric} by={choice.by} now={now} scrub={start.scrub} peek={peek} onChange={pick} /></Rise> : null)}
              </Pane>
            ) : null}
            {seen.limits ? (
              <Pane on={choice.tab === "limits"} side={1}>
                {page("limits", <Limits views={views} head={head} now={now} read={read} />)}
              </Pane>
            ) : null}
            <Fade edge="top" />
            <Fade edge="bottom" size={20} />
          </View>
          <View style={{ alignItems: "center", paddingTop: 4, paddingBottom: Math.max(insets.bottom, 12) }}>
            <Dock<UsageTab>
              value={choice.tab}
              onChange={go}
              tabs={[{ id: "history", label: "History", icon: "chart" }, { id: "limits", label: "Limits", icon: "gauge", dot: head.count ? C.warn : undefined }]}
            />
          </View>
        </>
      )}
    </View>
  );
}
