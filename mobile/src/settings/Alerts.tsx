import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { anyAllowed, PREF, type Permission } from "../alerts/notifier";
import type { Category } from "../alerts/events";
import { ui } from "../connect/parts";
import { demoAlerts } from "../demo";
import type { DemoAlert } from "../demo/alerts";
import { setPrefs, usePrefs } from "../hooks/usePrefs";
import type { AppPrefs } from "../lib/prefs";
import type { AppSettingsParams } from "../lib/stack";
import { alertsPlatform } from "../platform/alerts";
import { haptic } from "../platform/native";
import { runtime } from "../platform/runtime";
import { Pill, Rise, T } from "../ui/controls";
import { Icon, type IconName } from "../ui/Icon";
import { Fold } from "../ui/Motion";
import { C } from "../ui/theme";
import { Group, Row, st, Toggle, ToggleRow, Well } from "./parts";

const CATEGORIES: { id: Category; icon: IconName; title: string; text: string }[] = [
  { id: "replies", icon: "chat", title: "Replies and finished work", text: "When a captain answers or wraps up" },
  { id: "attention", icon: "flag", title: "Needs you", text: "Questions, approvals, and findings" },
  { id: "failures", icon: "alert", title: "Failures", text: "When work stops on an error" },
];

const PREVIEW: Record<NonNullable<AppSettingsParams["alerts"]>, Permission> = { on: "granted", ask: "undetermined", denied: "denied" };
type Picks = Pick<AppPrefs, "alerts" | "alertReplies" | "alertAttention" | "alertFailures" | "keepWatching" | "liveActivity">;
const SHOWN: Picks = { alerts: true, alertReplies: true, alertAttention: true, alertFailures: true, keepWatching: false, liveActivity: true };

/** A slimmer switch row for what sits under the main one. */
function Sub({ icon, title, text, on, onChange }: { icon: IconName; title: string; text: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <View style={[s.sub, ui.divider]}>
      <View style={s.mark}><Icon name={icon} size={16} color={on ? C.soft : C.faint} weight={1.9} /></View>
      <Pressable style={{ flex: 1 }} accessible={false} onPress={() => { haptic.tap(); onChange(!on); }}>
        <T style={s.title}>{title}</T>
        <T style={st.tiny}>{text}</T>
      </Pressable>
      <Toggle on={on} onChange={onChange} label={title} />
    </View>
  );
}

const TRIES: { id: DemoAlert; label: string; icon: IconName }[] = [
  { id: "notify", label: "Notification", icon: "bell" },
  { id: "live", label: "Live Activity", icon: "island" },
  { id: "liveask", label: "Needs you", icon: "flag" },
  { id: "livedone", label: "Done", icon: "check" },
];

/** Demo builds only: the real thing, with made-up captains. */
function Try({ first }: { first?: DemoAlert }) {
  const [said, setSaid] = useState("");
  const [busy, setBusy] = useState<DemoAlert | null>(null);
  const fired = useRef(false);
  const run = useCallback(async (kind: DemoAlert) => {
    if (!demoAlerts || !alertsPlatform) return;
    setBusy(kind);
    const text = await demoAlerts.demoAlert(kind, { center: alertsPlatform.center, live: alertsPlatform.live?.center ?? null, ask: () => runtime.ask() }).catch(() => "That didn't work.");
    setBusy(null);
    setSaid(text);
  }, []);
  useEffect(() => {
    if (!first || fired.current) return;
    fired.current = true;
    // Lets the screen settle first.
    setTimeout(() => void run(first), 1500);
  }, [first, run]);
  if (!demoAlerts || !alertsPlatform) return null;
  return (
    <View style={s.try}>
      <T style={[st.kicker, { paddingHorizontal: 4 }]}>Try it</T>
      <View style={s.tries}>
        {TRIES.filter((t) => t.id === "notify" || alertsPlatform?.live).map((t) => (
          <Pill key={t.id} icon={t.icon} label={t.label} busy={busy === t.id} disabled={!!busy} onPress={() => { haptic.tap(); void run(t.id); }} />
        ))}
      </View>
      <Fold open={!!said}>
        <Rise key={said}><T style={[st.tiny, { paddingHorizontal: 4 }]}>{said}</T></Rise>
      </Fold>
    </View>
  );
}

/** Notification and Live Activity settings. Renders nothing where the app has neither. */
export function AlertSettings({ preview, stage }: { preview?: AppSettingsParams["alerts"]; stage?: DemoAlert }) {
  const real = useSyncExternalStore(runtime.subscribe, runtime.getAlerts);
  const app = useSyncExternalStore(runtime.subscribe, runtime.get);
  const stored = usePrefs();
  const [fake, setFake] = useState(() => ({ permission: PREVIEW[preview ?? "on"], picks: SHOWN }));
  if (!real.supported && !preview) return null;

  const permission = preview ? fake.permission : real.permission;
  const canWatch = preview ? true : real.canWatch;
  const live = preview ? (preview === "denied" ? "off" : "on") : real.live;
  const p: Picks = preview ? fake.picks : stored;
  const set = (patch: Partial<Picks>) => (preview ? setFake((f) => ({ ...f, picks: { ...f.picks, ...patch } })) : setPrefs(patch));
  const on = permission === "granted" && p.alerts;
  const denied = permission === "denied";
  const liveOn = live === "on" && p.liveActivity;
  const watch = canWatch && (on || liveOn);

  const flip = async (next: boolean) => {
    if (next && permission === "undetermined") {
      const got = preview ? "granted" : await runtime.ask();
      if (preview) setFake((f) => ({ ...f, permission: got }));
      if (got !== "granted") return;
    }
    const none = !CATEGORIES.some((c) => p[PREF[c.id]]);
    set(next && none ? { alerts: true, alertReplies: true, alertAttention: true, alertFailures: true } : { alerts: next });
  };

  const text = denied
    ? "Turned off in iOS Settings"
    : permission === "undetermined"
      ? "Hear from captains when you're elsewhere"
      : !on
        ? "Off on this phone"
        : anyAllowed(p)
          ? "On for this phone"
          : "Choose what to hear about";

  const watchRow = <Sub icon="gauge" title="Keep watching my tasks" text="Follows work you start here for longer. iOS shows its own progress view while it does." on={p.keepWatching} onChange={(v) => set({ keepWatching: v })} />;

  return (
    <Group bare title={live === "none" ? "Notifications" : "Notifications and Live Activity"}>
      <View>
        <View style={ui.cluster}>
          {denied ? (
            <View style={s.denied}>
              <View style={[st.line, { gap: 11 }]}>
                <Well icon="bell" color={C.warn} />
                <View style={{ flex: 1, gap: 1 }}>
                  <T style={st.title}>Notifications are blocked</T>
                  <T style={st.small}>Allow notifications for TwanAgent in iOS Settings to get alerts here.</T>
                </View>
              </View>
              <View style={{ alignSelf: "flex-start", marginLeft: 45 }}>
                <Pill icon="forward" label="Open iOS Settings" onPress={() => { haptic.tap(); runtime.openSettings(); }} />
              </View>
            </View>
          ) : (
            <ToggleRow icon="bell" tint={on ? C.accentSoft : undefined} title="Allow notifications" text={text} on={on} onChange={(v) => void flip(v)} />
          )}
          <Fold open={on}>
            {CATEGORIES.map((c) => {
              const key = PREF[c.id];
              return <Sub key={c.id} icon={c.icon} title={c.title} text={c.text} on={p[key]} onChange={(v) => set({ [key]: v })} />;
            })}
            {canWatch && live === "none" ? watchRow : null}
          </Fold>
        </View>

        {live !== "none" ? (
          <View style={[ui.cluster, { marginTop: 10 }]}>
            {live === "off" ? (
              <Row icon="island" tint={C.warn} title="Live Activity is blocked" text="Allow Live Activities for TwanAgent in iOS Settings" onPress={() => runtime.openSettings("live")} />
            ) : (
              <ToggleRow icon="island" tint={liveOn ? C.accentSoft : undefined} title="Live Activity" text={liveOn ? "Active work on the Lock Screen and in the Dynamic Island" : "Off on this phone"} on={liveOn} onChange={(v) => set({ liveActivity: v })} />
            )}
            <Fold open={watch}>{watchRow}</Fold>
          </View>
        ) : null}

        <Fold open={!denied || liveOn}>
          <T style={[st.tiny, s.note]}>
            {liveOn ? "Alerts and updates" : "Alerts"} arrive only while iOS lets the app run. After you leave, that is briefly, then now and then when iOS allows a refresh. Nothing comes through once you force quit.
          </T>
        </Fold>

        {app.k === "live" && app.demo && (!preview || stage) ? <Try first={stage} /> : null}
      </View>
    </Group>
  );
}

const s = StyleSheet.create({
  sub: { flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 12, paddingVertical: 8, minHeight: 50 },
  mark: { width: 34, alignItems: "center" },
  title: { fontSize: 14.5, lineHeight: 19, fontWeight: "500" },
  denied: { padding: 12, gap: 10 },
  note: { paddingHorizontal: 4, paddingTop: 8 },
  try: { marginTop: 16, gap: 8 },
  tries: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
