import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { AppState, StyleSheet, View } from "react-native";
import type { CaptainRef } from "../client/types";
import { useLinger } from "../hooks/useAnimate";
import { useModelSettings } from "../hooks/useModelSettings";
import { useRefresh } from "../hooks/useRefresh";
import { useConfig } from "../hooks/useSettings";
import { summarize } from "../lib/models";
import { PAGES, pageSummary, type SettingsPage } from "../lib/settings";
import type { ConfigParams, ConfigStart } from "../lib/stack";
import { tintOf } from "../lib/tint";
import { haptic } from "../platform/native";
import type { Routine } from "../protocol/types";
import { ApprovalsPage, ToolsPage } from "../settings/Access";
import { EditContext, useEdit, type Editing } from "../settings/context";
import { BehaviorPage, ProfilePage, TeamPage } from "../settings/General";
import { Group, Intro, Nothing, Page, Row, Skeleton, st, useLeaveGuard } from "../settings/parts";
import { RoutineEditor, RoutineFoot, useRoutineEditor } from "../settings/RoutineEditor";
import { MacrosPage, MemoryPage, RoutinesPage, useMemoryDrafts } from "../settings/Work";
import { Avatar, Backdrop } from "../ui/Avatar";
import { Banner } from "../ui/Banner";
import { Empty, Pill, Press, Rise, T } from "../ui/controls";
import type { IconName } from "../ui/Icon";
import { C } from "../ui/theme";

const ICONS: Record<SettingsPage, IconName> = { profile: "person", behavior: "sliders", team: "team", tools: "wrench", approvals: "shield", routines: "clock", macros: "bolt", memory: "brain" };
const GROUPS = [...new Set(PAGES.map((p) => p.group))];
const BODY: Record<Exclude<SettingsPage, "memory">, () => ReactNode> = { profile: ProfilePage, behavior: BehaviorPage, team: TeamPage, tools: ToolsPage, approvals: ApprovalsPage, routines: RoutinesPage, macros: MacrosPage };

type Frame = Omit<ComponentProps<typeof Page>, "children">;
type Props = ConfigParams & { focused: boolean; onBack: () => void; onGo: (to: ConfigStart) => void; /** Opens the chat, when settings were opened from the list. */ onChat?: (r: CaptainRef) => void; onLock?: (locked: boolean) => void };

function Overview({ where, onChat }: { where: string; onChat?: () => void }) {
  const { config, captain, model, go } = useEdit();
  const tint = tintOf(captain);
  const hue = `#${tint.markRgb.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
  const sum = model ? summarize(model.groups, model.now).name : "";
  return (
    <>
      <Rise style={s.hero}>
        <Press onPress={() => { haptic.tap(); go({ page: "profile" }); }} label={`Edit ${captain.name || "this captain"}'s profile`} scale={0.94}>
          <Avatar tint={tint} seed={captain.seed} size={60} moving glow />
        </Press>
        <View style={{ alignItems: "center", gap: 2 }}>
          <T accessibilityRole="header" style={s.name} numberOfLines={2}>{captain.name.trim() || "Captain"}</T>
          {where ? <T style={[st.small, { color: C.dim, textAlign: "center" }]} numberOfLines={1}>{where}</T> : null}
        </View>
        {onChat ? <View style={{ marginTop: 4 }}><Pill icon="chat" label="Open chat" onPress={onChat} /></View> : null}
      </Rise>
      {GROUPS.map((g, i) => (
        <Group key={g} title={g} delay={40 + i * 40}>
          {PAGES.filter((p) => p.group === g).map((p) => (
            <Row key={p.id} icon={ICONS[p.id]} tint={hue} title={p.label} text={pageSummary(p.id, config, sum)} lines={1} onPress={() => go({ page: p.id })} />
          ))}
        </Group>
      ))}
    </>
  );
}

function MemoryFrame({ frame, intro }: { frame: Frame; intro: ReactNode }) {
  const d = useMemoryDrafts();
  useLeaveGuard(d.dirty);
  return <Page {...frame}>{intro}<MemoryPage d={d} /></Page>;
}

function RoutineFrame({ frame, found, isNew }: { frame: Frame; found: Routine | undefined; isNew: boolean }) {
  const { show } = useEdit();
  const e = useRoutineEditor(found, isNew, show);
  if (!isNew && !e.base) return <Page {...frame}><Nothing icon="clock" title="Routine not found" text="It may have been deleted elsewhere." /></Page>;
  return <Page {...frame} foot={<RoutineFoot e={e} />}><RoutineEditor e={e} /></Page>;
}

/** A captain's settings: an overview, or one of its pages. */
export function ConfigScreen({ target, page, routine, show, focused, onBack, onGo, onChat, onLock }: Props) {
  const { view, act, load, models, host, hostId, online, chat, listed, old } = useConfig(target, focused);
  const { refreshing, refresh } = useRefresh(true);
  const [pulling, setPulling] = useState(false);
  const id = target.captain.id;
  const config = view.config;
  const live = chat?.chat ?? null;
  // Only these pages show models. They come straight from the host, with or without an open chat.
  const showsModel = (!page || page === "profile" || page === "team") && !routine;
  const asksModel = showsModel && online && !old;
  const stored = view.noModel ? undefined : (view.model ?? live?.model);
  const model = useModelSettings(`${hostId}/${id}`, stored, asksModel, models, { groups: view.groups, error: view.groups ? "" : view.modelError });
  const modelError = model ? "" : (view.modelError ?? "");
  const modelLoading = !model && asksModel && !view.noModel && !modelError;
  useEffect(() => {
    if (!asksModel || !focused) return;
    const sub = AppState.addEventListener("change", (s) => s === "active" && void models.load(true));
    return () => sub.remove();
  }, [asksModel, focused, models]);

  const latest = listed ?? live?.captain ?? target.captain;
  const shown = config?.captain;
  const captain = useMemo(() => (shown ? { ...latest, name: shown.name, color: shown.color, color_id: shown.color_id, seed: shown.seed, project: shown.project } : latest), [latest, shown]);
  const name = captain.name.trim() || "Captain";
  const tint = tintOf(captain);
  const hostName = host?.host.name ?? "The host";
  const down = host?.phase === "offline" || !host;
  const late = useLinger(!!config && !online, down ? 0 : 1200);
  const slow = useLinger(!config && host?.phase === "connecting", 6000);

  const reload = useCallback(() => void load(), [load]);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const pull = useCallback(async () => {
    haptic.light();
    setPulling(true);
    await Promise.all([load(), showsModel ? models.load(true) : null, new Promise((r) => setTimeout(r, 500))]);
    if (page === "tools") act.loadTools();
    if (alive.current) setPulling(false);
  }, [load, act, page, models, showsModel]);

  const info = PAGES.find((p) => p.id === page);
  const title = routine ? (routine === "new" ? "New routine" : "Edit routine") : (info?.label ?? "Captain settings");
  const frame: Frame = {
    title,
    sub: info ? name : undefined,
    backTo: routine ? "routines" : info ? "settings" : onChat ? "captains" : name,
    onBack,
    onLock,
    backdrop: <Backdrop a={tint.a} b={tint.b} seed={captain.seed} fade={0.55} />,
  };

  if (!config) {
    const again = (run: () => void, busy: boolean) => <Pill label="Try again" icon="refresh" busy={busy} onPress={run} />;
    let body: ReactNode;
    if (old) body = <Empty icon="desktop" title="Update TwanAgent" text={`This version of TwanAgent on ${host?.host.name ?? "this host"} can't show captain settings on your phone yet. Update it, or change them on the desktop.`}>{host?.phase === "relayed" ? again(() => void refresh(), refreshing) : null}</Empty>;
    else if (!online && (down || slow)) body = <Empty icon="offline" title={down ? `${hostName} is offline` : `Still connecting to ${hostName}`} text="Settings load once it's back. Check that it's awake and that Tailscale is on.">{again(() => void refresh(), refreshing)}</Empty>;
    else if (view.error && !view.loading) body = <Empty icon="alert" title="Couldn't load settings" text={view.error}>{again(() => void load(), false)}</Empty>;
    else return <Page {...frame}><Skeleton groups={info ? [2, 3] : undefined} /></Page>;
    return <Page {...frame} centered>{body}</Page>;
  }

  const edit: Editing = { config, captain, act, online, running: live ? live.live.running : latest.status === "working", model, modelLoading, modelError, reloadModel: () => void models.load(true), reload, groups: model?.groups ?? view.groups, tools: view.tools, toolsError: view.toolsError, go: onGo, show };
  const full: Frame = {
    ...frame,
    end: show === "end",
    picking: show === "model" ? "model" : undefined,
    banner: late ? <Banner down={down} text={down ? `${hostName} is offline. You can edit again once it's back.` : `Reconnecting to ${hostName}…`} onRetry={() => void refresh()} />
      : view.error && online && !view.loading ? <Banner text={`Couldn't refresh. ${view.error}`} onRetry={() => void load()} /> : null,
    refresh: online && !routine ? { on: pulling, run: () => void pull() } : undefined,
  };
  const intro = info ? <Intro>{info.text}</Intro> : null;
  const Body = page && page !== "memory" ? BODY[page] : null;

  return (
    <EditContext.Provider value={edit}>
      {routine ? <RoutineFrame frame={full} isNew={routine === "new"} found={config.routines.find((r) => r.id === routine)} />
        : page === "memory" ? <MemoryFrame frame={full} intro={intro} />
        : Body ? <Page {...full}>{intro}<Body /></Page>
        : <Page {...full}><Overview where={[captain.project, host?.host.name].filter(Boolean).join(" · ")} onChat={onChat && (() => onChat({ hostId, captain }))} /></Page>}
    </EditContext.Provider>
  );
}

const s = StyleSheet.create({
  hero: { alignItems: "center", gap: 8, marginBottom: -6 },
  name: { fontSize: 23, lineHeight: 28, fontWeight: "700", letterSpacing: -0.4, textAlign: "center" },
});
