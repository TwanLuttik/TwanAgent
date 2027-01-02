import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useState } from "react";
import { BackHandler, Keyboard, Pressable, StyleSheet, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Paired } from "../client/manager";
import { AddressPairing, ConnectProblem, type StartPairing } from "../connect";
import { Expiry, Fact, Facts, Labeled, networkIcon, Notice, ui } from "../connect/parts";
import { explainPairing, type Explained } from "../lib/errors";
import { tintOf } from "../lib/tint";
import { deviceName, haptic } from "../platform/native";
import { unb64 } from "../protocol/bytes";
import { fingerprint } from "../protocol/crypto";
import { endpointAddress, endpointKind, isPairingLink, parsePairingLink } from "../protocol/link";
import type { PairingLink } from "../protocol/types";
import { Avatar, Backdrop } from "../ui/Avatar";
import { Field, Pill, Rise, RowPress, T } from "../ui/controls";
import { Icon, type IconName } from "../ui/Icon";
import { Fold } from "../ui/Motion";
import { C } from "../ui/theme";
import { Scanner } from "./Scanner";

type Phase = { k: "start"; error?: Explained } | { k: "scan" } | { k: "address" } | { k: "confirm"; link: PairingLink; joining: boolean; error?: Explained };

export type Incoming = { url: string; n: number } | null;

export function PairScreen({ incoming, notice, replacing, onJoin, onPaired, preview, onCancel, onDemo }: { incoming: Incoming; notice?: string; replacing?: string; onJoin: (link: PairingLink, name: string) => Promise<void>; onPaired: (p: Paired) => Promise<void>; preview?: StartPairing; onCancel?: () => void; onDemo?: () => void }) {
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<Phase>({ k: preview ? "address" : "start" });
  const [text, setText] = useState("");
  const [name, setName] = useState(deviceName);
  const tint = tintOf("#346bf1");

  const take = (raw: string) => {
    try {
      setPhase({ k: "confirm", link: parsePairingLink(raw), joining: false });
      Keyboard.dismiss();
      setText("");
    } catch (e) {
      haptic.error();
      setPhase({ k: "start", error: explainPairing(e) });
    }
  };
  useEffect(() => {
    if (incoming) take(incoming.url);
  }, [incoming]);

  const paste = async () => {
    const clip = (await Clipboard.getStringAsync().catch(() => "")).trim();
    if (clip) take(clip);
    else {
      haptic.warn();
      setPhase({ k: "start", error: { title: "Nothing to paste", text: "Copy the pairing link in TwanAgent on your computer first.", tips: [] } });
    }
  };

  const join = async (link: PairingLink) => {
    Keyboard.dismiss();
    setPhase({ k: "confirm", link, joining: true });
    try {
      await onJoin(link, name.trim() || deviceName());
      haptic.success();
    } catch (e) {
      haptic.error();
      setPhase({ k: "confirm", link, joining: false, error: explainPairing(e, link.endpoints) });
    }
  };

  const leaveConfirm = useCallback(() => (onCancel ? onCancel() : setPhase({ k: "start" })), [onCancel]);
  const leaveAddress = useCallback(() => (onCancel && !preview ? onCancel() : setPhase({ k: "start" })), [onCancel, preview]);

  const step = phase.k;
  const joining = phase.k === "confirm" && phase.joining;
  useEffect(() => {
    if (step === "address" || step === "scan") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (step === "confirm") {
        if (!joining) leaveConfirm();
        return true;
      }
      if (!onCancel) return false;
      onCancel();
      return true;
    });
    return () => sub.remove();
  }, [step, joining, leaveConfirm, onCancel]);

  const error = phase.k === "start" || phase.k === "confirm" ? phase.error : undefined;
  return (
    <View style={{ flex: 1, backgroundColor: C.canvas }}>
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 420 }}>
        <Backdrop a={tint.a} b={[124, 92, 255]} seed={42} fade={0.15} />
      </View>
      <KeyboardAwareScrollView
        style={{ flex: 1 }}
        mode="layout"
        bottomOffset={96}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        indicatorStyle="white"
        contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 22, paddingTop: insets.top + 20, paddingBottom: insets.bottom + 18, width: "100%", maxWidth: 520, alignSelf: "center" }}
      >
        {phase.k === "address" ? (
          <AddressPairing name={name.trim() || deviceName()} replacing={replacing} onPaired={onPaired} start={preview} initial={preview ? "100.100.1.10" : undefined} onBack={leaveAddress} />
        ) : phase.k === "confirm" ? (
          <Rise key="confirm" from={0} x={20} style={{ gap: 18 }}>
            <Avatar tint={tint} seed={42} size={56} moving glow />
            <View style={{ gap: 6 }}>
              <T style={[ui.kicker, { color: C.accentSoft }]}>Join this workspace?</T>
              <T accessibilityRole="header" style={ui.title}>{phase.link.identity_name || "Unnamed workspace"}</T>
              <T style={ui.body}>This phone will be able to see and control your captains. Only continue if you made this code yourself.</T>
            </View>
            <Facts>
              <Fact icon="key" label="Fingerprint" value={fingerprint(unb64(phase.link.identity))} />
              {phase.link.endpoints.map((e) => (
                <Fact key={e} icon={networkIcon(endpointKind(e))} label={endpointKind(e)} value={endpointAddress(e)} warn={endpointKind(e) === "Internet"} />
              ))}
              {phase.link.expires_at ? <Expiry at={phase.link.expires_at} /> : null}
            </Facts>
            <Labeled label="Name for this phone">
              <Field accessibilityLabel="Name for this phone" value={name} onChangeText={setName} maxLength={60} editable={!phase.joining} returnKeyType="done" style={s.field} />
            </Labeled>
            {replacing ? <Notice text={`Joining replaces your connection to ${replacing}.`} /> : null}
            {error ? <ConnectProblem e={error} /> : null}
            <View style={{ gap: 10 }}>
              <Pill large tone="solid" label={error ? "Try again" : "Join"} busy={phase.joining} onPress={() => join(phase.link)} />
              <Pill large label="Cancel" disabled={phase.joining} onPress={leaveConfirm} />
            </View>
          </Rise>
        ) : (
          <Rise key="start" from={10} style={{ gap: 20 }}>
            <Avatar tint={tint} seed={42} size={64} moving={phase.k !== "scan"} glow />
            <View style={{ gap: 8 }}>
              <T accessibilityRole="header" style={s.hero}>Your captains,{"\n"}wherever you are</T>
              <T style={ui.body}>Open TwanAgent on your computer, turn on mobile access, and scan the pairing code.</T>
            </View>
            {notice && !error ? <Notice text={notice} /> : null}
            {error ? <ConnectProblem e={error} /> : null}
            <View style={{ gap: 12 }}>
              <Pill large tone="solid" icon="qr" label="Scan pairing code" onPress={() => { haptic.light(); setPhase({ k: "scan" }); }} />
              <View style={ui.cluster}>
                <Way icon="paste" title="Paste link" text="Use a pairing link you copied" onPress={paste} />
                <View style={ui.divider}>
                  <Way icon="link" title="Connect with address" text="Enter your computer's Tailscale address" onPress={() => setPhase({ k: "address" })} />
                </View>
              </View>
              <View style={{ gap: 10 }}>
                <Field accessibilityLabel="Pairing link" value={text} onChangeText={(t) => { setText(t); if (t.length - text.length > 40 && isPairingLink(t)) take(t); }} placeholder="Or enter a twanagent://pair link" autoCapitalize="none" autoCorrect={false} spellCheck={false} keyboardType="url" returnKeyType="go" clearButtonMode="while-editing" onSubmitEditing={() => text && take(text)} style={s.field} />
                <Fold open={!!text.trim()} gap={10}><Pill large tone="accent" label="Continue" onPress={() => take(text)} /></Fold>
              </View>
            </View>
            {onDemo || onCancel ? (
              <View style={{ alignItems: "center" }}>
                {onDemo ? <Quiet label="Explore the demo" onPress={onDemo} /> : null}
                {onCancel ? <Quiet label="Cancel" onPress={onCancel} /> : null}
              </View>
            ) : null}
          </Rise>
        )}
      </KeyboardAwareScrollView>
      {phase.k === "scan" ? <Scanner onClose={() => setPhase({ k: "start" })} onScan={take} /> : null}
    </View>
  );
}

function Way({ icon, title, text, onPress }: { icon: IconName; title: string; text: string; onPress: () => void }) {
  return (
    <RowPress onPress={() => { haptic.tap(); onPress(); }} label={title} hint={text} style={s.way}>
      <View style={ui.well}><Icon name={icon} size={17} color={C.soft} /></View>
      <View style={{ flex: 1 }}>
        <T style={{ fontSize: 15.5, lineHeight: 21, fontWeight: "600" }}>{title}</T>
        <T style={ui.small}>{text}</T>
      </View>
      <Icon name="right" size={14} color={C.faint} />
    </RowPress>
  );
}

function Quiet({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [s.quiet, pressed && { opacity: 0.5 }]}>
      <T style={{ fontSize: 15, fontWeight: "600", color: C.accentSoft }}>{label}</T>
    </Pressable>
  );
}

const s = StyleSheet.create({
  hero: { fontSize: 32, lineHeight: 38, fontWeight: "700", letterSpacing: -0.8 },
  field: { minHeight: 48, fontSize: 16 },
  way: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 62, paddingHorizontal: 14, paddingVertical: 11 },
  quiet: { minHeight: 44, paddingHorizontal: 20, justifyContent: "center" },
});
