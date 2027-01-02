import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import { BackHandler, Keyboard, View } from "react-native";
import { pairByAddress, type AddressPairing as Attempt, type Paired } from "../client/manager";
import { explainAddress, type Explained } from "../lib/errors";
import { haptic, platform, random } from "../platform/native";
import { shortAddress } from "../protocol/address";
import { unb64 } from "../protocol/bytes";
import { ConnectError, type JoinAsk } from "../protocol/connection";
import { fingerprint } from "../protocol/crypto";
import { Breathing, Field, Glyph, Pill, Rise, T } from "../ui/controls";
import { BackButton } from "../ui/Header";
import { Fold } from "../ui/Motion";
import { C } from "../ui/theme";
import { currentNetwork } from "./network";
import { AddressField, AddressHint, ConnectProblem, Expiry, Fact, Facts, Labeled, networkIcon, Notice, peekAddress, ui, VerifyCode } from "./parts";

type Shown = Omit<JoinAsk, "confirm">;
type Hooks = { name: string; onCode: (ask: Shown) => void; onApproved: () => void };
export type StartPairing = (address: string, hooks: Hooks) => Attempt;

type Phase =
  | { k: "enter"; error?: Explained }
  | { k: "dialing" }
  | { k: "compare"; ask: Shown; confirmed: boolean; approved: boolean }
  | { k: "saving" };

const real: StartPairing = (address, h) => pairByAddress(address, { ...h, random, platform });

/** Pair with a desktop by its Tailscale address, comparing a code on both screens. */
export function AddressPairing({ name: initialName, replacing, onPaired, onBack, start = real, initial = "" }: { name: string; replacing?: string; onPaired: (p: Paired) => Promise<void>; onBack: () => void; start?: StartPairing; initial?: string }) {
  const [text, setText] = useState(initial);
  const [name, setName] = useState(initialName);
  const [phase, setPhase] = useState<Phase>({ k: "enter" });
  const attempt = useRef<Attempt | null>(null);
  const paired = useRef(onPaired);
  paired.current = onPaired;

  const drop = () => {
    const a = attempt.current;
    attempt.current = null;
    a?.cancel();
  };
  useEffect(() => drop, []);

  const go = (input = text) => {
    if (attempt.current) return;
    Keyboard.dismiss();
    let compared = false;
    let a: Attempt;
    const mine = () => attempt.current === a;
    try {
      a = start(input, {
        name: name.trim() || initialName,
        onCode: (ask) => {
          if (!mine()) return;
          compared = true;
          haptic.light();
          setPhase({ k: "compare", ask, confirmed: false, approved: false });
        },
        onApproved: () => mine() && setPhase((p) => (p.k === "compare" ? { ...p, approved: true } : p)),
      });
    } catch (e) {
      haptic.error();
      return setPhase({ k: "enter", error: explainAddress(e) });
    }
    attempt.current = a;
    setPhase({ k: "dialing" });
    a.done.then(
      async (p) => {
        if (!mine()) return p.session.close();
        attempt.current = null;
        setPhase({ k: "saving" });
        try {
          await paired.current(p);
          haptic.success();
        } catch (e) {
          haptic.error();
          setPhase({ k: "enter", error: explainAddress(e) });
        }
      },
      (e) => {
        if (!mine()) return;
        attempt.current = null;
        if (e instanceof ConnectError && e.kind === "cancelled") return setPhase({ k: "enter" });
        haptic.error();
        setPhase({ k: "enter", error: explainAddress(e, a.address.url, compared, currentNetwork()) });
      },
    );
  };
  const cancel = () => {
    drop();
    setPhase({ k: "enter" });
  };
  const paste = async () => {
    const clip = (await Clipboard.getStringAsync().catch(() => "")).trim();
    if (clip) {
      setText(clip.slice(0, 300));
      setPhase({ k: "enter" });
    }
  };

  const step = phase.k;
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (step === "enter") onBack();
      else if (step !== "saving") cancel();
      return true;
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, onBack]);

  useEffect(() => {
    if (initial && start !== real) go(initial);
    // Only the demo preview starts by itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phase.k === "saving") {
    return (
      <Rise key="saving" style={{ alignItems: "center", gap: 14, padding: 40 }}>
        <Glyph state="active" size={28} />
        <Breathing style={ui.body}>Finishing up…</Breathing>
      </Rise>
    );
  }

  if (phase.k === "compare") {
    const { ask, confirmed, approved } = phase;
    const a = attempt.current?.address;
    return (
      <Rise key="compare" from={0} x={20} style={{ gap: 18 }}>
        <View style={{ gap: 6 }}>
          <T style={[ui.kicker, { color: C.accentSoft }]}>{ask.identityName || "Unnamed workspace"}</T>
          <T accessibilityRole="header" style={ui.title}>Do the codes match?</T>
          <T style={ui.body}>Check that TwanAgent on your computer shows the same code, then approve on both.</T>
        </View>
        <View style={{ gap: 16, paddingVertical: 6 }}>
          <VerifyCode code={ask.code} />
          <View style={{ gap: 8, alignSelf: "center" }}>
            <Step done={confirmed} text={confirmed ? "Confirmed on this phone" : "Confirm on this phone"} />
            <Step done={approved} waiting={confirmed && !approved} text={approved ? "Approved on your computer" : confirmed ? "Waiting for approval on your computer" : "Approve on your computer"} />
          </View>
        </View>
        <Facts>
          <Fact icon="desktop" label="Computer" value={ask.hostName || "Unnamed"} />
          {a ? <Fact icon={networkIcon(a.kind)} label={a.kind} value={shortAddress(a.url)} /> : null}
          <Fact icon="key" label="Fingerprint" value={fingerprint(unb64(ask.identity))} />
          <Expiry at={ask.expiresAt} />
        </Facts>
        {replacing ? <Notice text={`Joining replaces your connection to ${replacing}.`} /> : null}
        <View style={{ gap: 10 }}>
          <Fold open={!confirmed} gap={10}>
            <Pill
              large
              tone="solid"
              icon="check"
              label="Codes match"
              onPress={() => {
                haptic.light();
                setPhase({ ...phase, confirmed: true });
                attempt.current?.confirm();
              }}
            />
          </Fold>
          {confirmed && approved ? null : <Pill large label={confirmed ? "Cancel" : "They don't match"} onPress={cancel} />}
        </View>
      </Rise>
    );
  }

  const dialing = phase.k === "dialing";
  const error = phase.k === "enter" ? phase.error : undefined;
  return (
    <View key="enter" style={{ gap: 18 }}>
      <View style={{ alignItems: "flex-start" }}>
        <BackButton onPress={dialing ? cancel : onBack} />
      </View>
    <Rise from={0} x={20} style={{ gap: 18 }}>
      <View style={{ gap: 8 }}>
        <T accessibilityRole="header" style={ui.title}>Connect with address</T>
        <T style={ui.body}>In TwanAgent on your computer, open Settings → Mobile and choose Pair a phone. Then enter the Tailscale address shown there.</T>
      </View>
      <Labeled label="Computer address">
        <View style={ui.row}>
          <AddressField
            style={{ flex: 1, minHeight: 48, fontSize: 16 }}
            value={text}
            autoFocus={!initial}
            editable={!dialing}
            onChangeText={(t) => {
              setText(t);
              if (error) setPhase({ k: "enter" });
            }}
            onSubmitEditing={() => text.trim() && go()}
          />
          <Pill icon="paste" a11y="Paste address" disabled={dialing} onPress={paste} />
        </View>
        <AddressHint text={text} idle="A Tailscale IP or MagicDNS name. Turn on Tailscale on this phone first." />
      </Labeled>
      <Labeled label="Name for this phone">
        <Field accessibilityLabel="Name for this phone" value={name} onChangeText={setName} maxLength={60} editable={!dialing} style={{ minHeight: 48, fontSize: 16 }} returnKeyType="go" onSubmitEditing={() => text.trim() && go()} />
      </Labeled>
      {error ? <ConnectProblem e={error} /> : null}
      <View style={{ gap: 10 }}>
        <Pill large tone="solid" label={dialing ? "Connecting" : error && peekAddress(text) ? "Try again" : "Connect"} busy={dialing} disabled={!text.trim()} onPress={() => go()} />
        <Fold open={dialing} gap={10}><Pill large label="Cancel" onPress={cancel} /></Fold>
      </View>
    </Rise>
    </View>
  );
}

function Step({ done, waiting, text }: { done: boolean; waiting?: boolean; text: string }) {
  return (
    <View style={ui.row} accessibilityLiveRegion="polite">
      <Rise key={String(done)} from={0} skip={!done}><Glyph state={done ? "done" : waiting ? "active" : "todo"} size={18} /></Rise>
      {waiting ? <Breathing style={[ui.small, { fontSize: 14, lineHeight: 20, color: C.soft, flexShrink: 1 }]}>{text}</Breathing> : <T style={[ui.small, { fontSize: 14, lineHeight: 20, flexShrink: 1, color: done ? C.ink : C.dim }]}>{text}</T>}
    </View>
  );
}
