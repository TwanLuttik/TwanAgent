import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import type { KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { LanguageSheet } from "../chat/Dictation";
import { HostList, PreferTailscale } from "../connect";
import { ui } from "../connect/parts";
import { languageName } from "../dictation/languages";
import { useAction, useConfirm, useToast } from "../hooks/useAction";
import { useClient, useClientState } from "../hooks/useClient";
import { useDictationPrefs } from "../hooks/useDictation";
import { useNow, useReducedMotion } from "../hooks/useMotion";
import { setPrefs, usePrefs } from "../hooks/usePrefs";
import { mayConfigure, reachable, useSetups } from "../hooks/useSettings";
import { findModel } from "../lib/models";
import type { AppSettingsParams } from "../lib/stack";
import { since } from "../lib/usage";
import { appInfo, haptic } from "../platform/native";
import { runtime } from "../platform/runtime";
import type { ModelGroup } from "../protocol/types";
import { AlertSettings } from "../settings/Alerts";
import { choiceControls, Group, Page, Row, st, ToggleRow, usePicker, Well } from "../settings/parts";
import { Pill, T } from "../ui/controls";
import { Fold } from "../ui/Motion";
import { ProviderMark } from "../ui/ProviderMark";
import { C, mono } from "../ui/theme";

/** Every host's models in one list. A provider counts as connected when any host has it. */
function mergeModels(lists: ModelGroup[][]): ModelGroup[] {
  const out = new Map<string, ModelGroup>();
  for (const g of lists.flat()) {
    const had = out.get(g.id);
    if (!had || (!had.available && g.available)) out.set(g.id, g);
    else if (had.available === g.available) out.set(g.id, { ...had, models: [...had.models, ...g.models.filter((m) => !had.models.some((x) => x.id === m.id))] });
  }
  return [...out.values()];
}

function DefaultModel() {
  const prefs = usePrefs();
  const { list, reload } = useSetups();
  const groups = useMemo(() => mergeModels(list.map((h) => h.setup?.groups ?? [])), [list]);
  const hit = findModel(groups, prefs.model);
  const loading = list.some((h) => h.loading);
  const failed = list.find((h) => h.error && !h.setup);
  const controls = choiceControls(groups, prefs.model, (id) => setPrefs({ model: id, modelName: findModel(groups, id)?.model.name ?? "" }));
  const open = usePicker("default", groups.length ? { controls, choice: { title: "Default model", none: { label: "Host default", note: "Set on each host" } } } : null);

  const offered = list.some((h) => mayConfigure(h.host));
  const anyUp = list.some((h) => reachable(h.host) && mayConfigure(h.host));
  const name = prefs.model ? (hit?.model.name ?? (prefs.modelName || prefs.model)) : "Host default";
  let text = prefs.model ? "Used for captains you create on this phone. Hosts without it use their own default." : "Captains you create on this phone start with their host's default model.";
  let warn = false;
  if (!groups.length) {
    if (!offered) text = "Update TwanAgent on your computer to create captains from this phone.";
    else if (loading) text = "Loading models…";
    else if (!anyUp) text = "Connect to a host to choose a model.";
    else if (failed) text = `Couldn't load models. ${failed.error}`;
    else text = "No models are available. Set up a provider on your desktop.";
  } else if (prefs.model && !hit?.group.available) {
    warn = true;
    text = "No connected host offers this model now, so new captains use their host's default.";
  }
  return (
    <Group title="Default model for new captains">
      <Row
        icon="sparkle"
        lead={hit ? <View style={ui.well}><ProviderMark provider={hit.group.id} size={17} /></View> : undefined}
        title={name}
        text={text}
        warn={warn}
        go="pick"
        onPress={groups.length ? open : failed && !loading ? reload : undefined}
        hint={groups.length ? "Chooses a model" : "Tries again"}
      />
    </Group>
  );
}

export function SettingsScreen({ at, host, end, alerts, stage, onBack, onLeft, onLock }: AppSettingsParams & { onBack: () => void; onLeft: (told: boolean) => void; onLock?: (locked: boolean) => void }) {
  const client = useClient();
  const { identity, hosts } = useClientState();
  const prefs = usePrefs();
  const voice = useDictationPrefs();
  const calm = useReducedMotion();
  const toast = useToast();
  const now = useNow(30000);
  const usage = useSyncExternalStore(client.usage.subscribe, client.usage.getState);
  const [languages, setLanguages] = useState(false);
  const { busy, run } = useAction();
  const leave = useConfirm(async () => onLeft(await client.leave()));
  const up = hosts.filter(reachable).length;
  const saved = Math.max(usage.accounts.savedAt, usage.history.savedAt);

  const scroller = useRef<KeyboardAwareScrollViewRef>(null);
  const landed = useRef(!at);
  const land = (part: AppSettingsParams["at"]) => (e: LayoutChangeEvent) => {
    if (landed.current || at !== part) return;
    landed.current = true;
    const y = e.nativeEvent.layout.y - 8;
    setTimeout(() => scroller.current?.scrollTo({ y, animated: false }), 0);
  };

  return (
    <Page title="Settings" backTo="captains" onBack={onBack} scroller={scroller} end={end} onLock={onLock}>
      <Group>
        <View style={st.row}>
          <Well icon="shield" color={C.accentSoft} />
          <View style={{ flex: 1, gap: 1 }}>
            <T style={st.title}>{identity.name || "Your workspace"}</T>
            <T selectable style={[st.small, { fontFamily: mono, fontSize: 12 }]}>{identity.fingerprint}</T>
          </View>
        </View>
        <Row icon="phone" title={identity.device || "This device"} text="Can control captains only" />
      </Group>

      <View onLayout={land("connection")}>
        <Group
          bare
          title="Connection"
          text={hosts.length ? `${up} of ${hosts.length} ${hosts.length === 1 ? "host" : "hosts"} connected` : undefined}
          right={<Pill icon="refresh" label="Reconnect" busy={!!busy} onPress={() => run("r", () => Promise.race([client.refresh(), new Promise((r) => setTimeout(r, 5000))]))} />}
        >
          <View style={{ gap: 10 }}>
            <HostList start={host} />
            <PreferTailscale flush />
          </View>
        </Group>
      </View>

      {runtime.getAlerts().supported || alerts ? (
        <View onLayout={land("alerts")}>
          <AlertSettings preview={alerts} stage={stage} />
        </View>
      ) : null}

      <Group title="Dictation">
        <Row icon="globe" title="Language" value={languageName(voice.locale)} go="pick" onPress={() => setLanguages(true)} />
        <ToggleRow icon="mic" title="Remove filler words" text="Drops “um” and “uh” from the text" on={voice.removeFillers} onChange={voice.setRemoveFillers} />
      </Group>

      <DefaultModel />

      <Group title="Feel">
        <ToggleRow icon="vibrate" title="Haptics" text="Small taps when you press, send, and switch" on={prefs.haptics} onChange={(on) => { setPrefs({ haptics: on }); if (on) haptic.medium(); }} />
        <ToggleRow icon="pause" title="Reduce avatar motion" text={calm ? "Avatars already hold still because Reduce Motion is on." : "Holds captain avatars still"} on={prefs.stillAvatars} onChange={(on) => setPrefs({ stillAvatars: on })} />
      </Group>

      <Group title="Storage">
        <Row
          icon="chart"
          title="Cached usage"
          text={saved ? `Saved ${since(saved, now)}. Clearing it only removes the copy on this phone.` : "Nothing cached on this phone."}
          right={<Pill label="Clear" a11y="Clear cached usage" disabled={!saved} onPress={() => { haptic.light(); client.usage.forget(); toast("Cached usage cleared"); }} />}
        />
      </Group>

      <Group title="About">
        <Row icon="info" title="Version" value={appInfo.version} />
        <Row icon={appInfo.dev ? "code" : "check"} title="Build" value={appInfo.dev ? "Dev" : "Release"} />
      </Group>

      <View style={{ gap: 8 }}>
        <Fold open={leave.phase === "confirm"} gap={8}>
          <T style={[st.small, { textAlign: "center", color: C.dim }]}>This removes access from this phone. You'll need to pair again.</T>
        </Fold>
        <Pill large icon="leave" tone={leave.phase === "idle" ? "plain" : "danger"} busy={leave.phase === "stopping"} label={leave.phase === "idle" ? "Leave" : "Tap again to leave"} onPress={leave.press} />
      </View>

      <LanguageSheet c={voice} open={languages} onClose={() => setLanguages(false)} bare />
    </Page>
  );
}
