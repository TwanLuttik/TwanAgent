import { Children, type ReactNode } from "react";
import { StyleSheet, View, type TextInputProps } from "react-native";
import { useNow } from "../hooks/useMotion";
import type { Explained } from "../lib/errors";
import { span } from "../lib/format";
import { parseAddress, spacedCode, type Address } from "../protocol/address";
import type { EndpointKind } from "../protocol/link";
import { Card, Field, Rise, T } from "../ui/controls";
import { Icon, type IconName } from "../ui/Icon";
import { alpha, C, ink, mono } from "../ui/theme";

export const networkIcon = (k: EndpointKind): IconName => (k === "Tailscale" ? "shield" : k === "This device" ? "phone" : "link");

/** The parsed address, or null while it isn't one. */
export function peekAddress(text: string): Address | null {
  try {
    return parseAddress(text);
  } catch {
    return null;
  }
}

export function AddressField(p: TextInputProps) {
  return <Field accessibilityLabel="Address" placeholder="100.101.102.103 or my-computer" autoCapitalize="none" autoCorrect={false} spellCheck={false} keyboardType="url" textContentType="none" autoComplete="off" returnKeyType="go" maxLength={300} clearButtonMode="while-editing" {...p} />;
}

/** Which network a typed address is on. */
export function AddressHint({ text, idle }: { text: string; idle: string }) {
  const a = text.trim() ? peekAddress(text) : null;
  if (!a) return <T style={ui.small}>{idle}</T>;
  const ts = a.kind === "Tailscale";
  return (
    <Rise key={a.kind} from={3} style={[ui.row, { gap: 7 }]}>
      <Icon name={networkIcon(a.kind)} size={14} color={ts ? C.accentSoft : C.muted} />
      <T style={[ui.small, { flex: 1, color: ts ? C.accentSoft : C.dim }]}>{a.kind === "Local network" ? "Local network. Allow local network must be on in TwanAgent." : `${a.kind} · port ${a.port}`}</T>
    </Rise>
  );
}

/** The code to compare with the computer, one tile per digit. */
export function VerifyCode({ code }: { code: string }) {
  const label = `Code ${code.split("").join(" ")}`;
  const groups = spacedCode(code).split(" ");
  if (!/^\d{6}$/.test(code))
    return (
      <T accessibilityLabel={label} style={ui.code} adjustsFontSizeToFit numberOfLines={1}>
        {spacedCode(code)}
      </T>
    );
  return (
    <View accessible accessibilityRole="text" accessibilityLabel={label} style={ui.codeRow}>
      {groups.map((g, gi) => (
        <View key={gi} style={ui.group}>
          {g.split("").map((d, i) => (
            <Rise key={i} delay={(gi * 3 + i) * 35} from={10} style={ui.tile}>
              <T maxFontSizeMultiplier={1.15} adjustsFontSizeToFit numberOfLines={1} style={ui.digit}>{d}</T>
            </Rise>
          ))}
        </View>
      ))}
    </View>
  );
}

/** Grouped facts with hairlines between them. */
export function Facts({ children }: { children: ReactNode }) {
  return (
    <View style={ui.cluster}>
      {Children.toArray(children).map((c, i) => (
        <View key={i} style={i > 0 && ui.divider}>{c}</View>
      ))}
    </View>
  );
}

export function Fact({ icon, label, value, warn }: { icon: IconName; label: string; value: ReactNode; warn?: boolean }) {
  return (
    <View style={ui.fact} accessible>
      <Icon name={warn ? "alert" : icon} size={16} color={warn ? C.warn : C.muted} />
      <T style={[ui.factLabel, warn && { color: C.warn }]}>{label}</T>
      {/* Never truncated: the end of a hostname is what identifies it. */}
      <T style={ui.factValue}>{value}</T>
    </View>
  );
}

export function Expiry({ at }: { at: number }) {
  const left = at - useNow();
  return <Fact icon="clock" label="Expires in" value={left > 0 ? span(left) : "Expired"} warn={left <= 0} />;
}

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <T style={ui.kicker}>{label}</T>
      {children}
    </View>
  );
}

export function Notice({ text }: { text: string }) {
  return (
    <Card tone={C.warn} style={[ui.row, { alignItems: "flex-start" }]}>
      <View style={{ paddingTop: 2 }}><Icon name="alert" size={16} color={C.warn} /></View>
      <T style={{ flex: 1, fontSize: 14, lineHeight: 20 }}>{text}</T>
    </Card>
  );
}

export function ConnectProblem({ e }: { e: Explained }) {
  return (
    <Rise key={e.title}>
      <Card tone={C.err} style={{ gap: 6, padding: 14, borderRadius: 16 }}>
        <View style={ui.row} accessibilityRole="alert">
          <Icon name="alert" size={16} color={C.err} />
          <T style={{ fontWeight: "600", flex: 1 }}>{e.title}</T>
        </View>
        <T style={[ui.small, { color: C.soft }]}>{e.text}</T>
        {e.tips.map((t) => (
          <View key={t} style={{ flexDirection: "row", gap: 8 }}>
            <T style={ui.small}>•</T>
            <T style={[ui.small, { flex: 1, color: C.soft }]}>{t}</T>
          </View>
        ))}
      </Card>
    </Rise>
  );
}

export const ui = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 9 },
  title: { fontSize: 28, lineHeight: 34, fontWeight: "700", letterSpacing: -0.6 },
  kicker: { fontSize: 13, lineHeight: 18, color: C.dim, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 22, color: C.dim },
  small: { fontSize: 13, lineHeight: 18, color: C.muted },
  cluster: { borderRadius: 18, borderCurve: "continuous", overflow: "hidden", backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair },
  divider: { borderTopWidth: StyleSheet.hairlineWidth * 2, borderColor: C.hair },
  fact: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 14, paddingVertical: 10 },
  factLabel: { fontSize: 14, lineHeight: 19, color: C.dim },
  factValue: { flex: 1, textAlign: "right", fontSize: 14, lineHeight: 19, fontWeight: "500", fontVariant: ["tabular-nums"] },
  code: { fontFamily: mono, fontSize: 40, lineHeight: 50, fontWeight: "700", letterSpacing: 4, textAlign: "center" },
  codeRow: { flexDirection: "row", gap: 14, alignSelf: "center", width: "100%", maxWidth: 360 },
  group: { flex: 1, flexDirection: "row", gap: 5 },
  tile: { flex: 1, height: 64, borderRadius: 12, borderCurve: "continuous", alignItems: "center", justifyContent: "center", backgroundColor: alpha(C.accent, 0.16), borderWidth: 1, borderColor: alpha(C.accentSoft, 0.35) },
  digit: { fontSize: 34, lineHeight: 42, fontWeight: "700", fontVariant: ["tabular-nums"], color: C.ink },
  well: { width: 34, height: 34, borderRadius: 10, borderCurve: "continuous", backgroundColor: ink(0.07), alignItems: "center", justifyContent: "center" },
});
