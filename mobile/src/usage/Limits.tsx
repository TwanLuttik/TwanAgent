import { memo } from "react";
import { StyleSheet, View } from "react-native";
import type { AccountView, Headline, Limit } from "../lib/forecast";
import { PROVIDER_COLORS, since } from "../lib/usage";
import { haptic } from "../platform/native";
import { Empty, Press, Rise, RowPress, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { alpha, C, ink } from "../ui/theme";
import { Block, Fill, Mark, Panel, u } from "./parts";

/** Solid is spent, faint is where this pace ends at reset, and the tick is how much of the window has passed. */
function Meter({ l, color, thin }: { l: Limit; color: string; thin?: boolean }) {
  return (
    <View style={{ height: thin ? 5 : 7 }} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: Math.round(l.used) }}>
      <View style={[StyleSheet.absoluteFill, s.track]}>
        <Fill share={l.projected / 100} color={color} opacity={0.28} />
        <Fill share={l.used / 100} color={color} />
      </View>
      {l.passed !== null && !thin ? <View style={[s.now, { left: `${l.passed * 100}%` }]} /> : null}
    </View>
  );
}

function LimitBlock({ l, color }: { l: Limit; color: string }) {
  return (
    <View style={{ gap: 8 }} accessible accessibilityLabel={`${l.label}: ${l.reset ? "" : `${Math.round(l.used)}% used. `}${l.title}. ${l.detail}`}>
      <View style={u.row}>
        <T style={[u.body, { flex: 1, color: C.soft }]} numberOfLines={1}>{l.label}</T>
        {l.reset ? <T style={[u.body, { color: C.ok, fontWeight: "600" }]}>Reset</T> : (
          <T style={[u.body, { fontWeight: "600" }]}>{Math.round(l.used)}%<T style={u.small}> used</T></T>
        )}
      </View>
      <Meter l={l} color={color} />
      <View style={[u.row, { justifyContent: "space-between" }]}>
        <T style={[u.small, { flexShrink: 1, color: l.warn ? C.warn : C.dim, fontWeight: l.warn ? "600" : "400" }]} numberOfLines={1}>{l.title}</T>
        {l.detail ? <T style={u.small} numberOfLines={1}>{l.detail}</T> : null}
      </View>
    </View>
  );
}

function Who({ v, dim }: { v: AccountView; dim?: boolean }) {
  return (
    <View style={[u.row, { flex: 1, gap: 10 }]}>
      <View style={[s.logo, dim && { opacity: 0.5 }]}><Mark provider={v.account.provider} size={16} /></View>
      <View style={{ flex: 1 }}>
        <T style={[u.body, { fontWeight: "600", fontSize: 15 }, dim && { color: C.dim }]} numberOfLines={1}>{v.name}</T>
        {v.detail ? <T style={u.small} numberOfLines={1}>{v.detail}</T> : null}
      </View>
    </View>
  );
}

function Value({ v }: { v: AccountView }) {
  if (!v.title) return null;
  return (
    <View style={{ alignItems: "flex-end", flexShrink: 1, maxWidth: "58%" }}>
      <T style={[u.body, { fontWeight: "600", fontSize: 15 }, v.warn && { color: C.warn }]} numberOfLines={1}>{v.title}</T>
      <T style={[u.small, { textAlign: "right" }]} numberOfLines={2}>{v.note}</T>
    </View>
  );
}

/** A reading much older than the rest is worth pointing out. */
const OLD = 30 * 60000;

export const Limits = memo(function Limits({ views, head, now, read }: { views: AccountView[]; head: Headline; now: number; read: number }) {
  if (!views.length) return <Empty icon="gauge" title="No accounts yet" text="Sign in to a provider in TwanAgent on your computer to see its limits here." />;
  const plans = views.filter((v) => v.kind === "plan");
  const rest = views.filter((v) => v.kind !== "plan");
  const tone = head.count ? C.warn : head.plans ? C.ok : C.muted;
  return (
    <View style={{ gap: 12 }}>
      <Rise style={[s.head, { backgroundColor: alpha(tone, 0.1) }]}>
        <View style={[s.headIcon, { backgroundColor: alpha(tone, 0.18) }]}><Icon name={head.count ? "alert" : head.plans ? "check" : "gauge"} size={16} color={tone} weight={2.3} /></View>
        <View style={{ flex: 1, gap: 2 }}>
          <T accessibilityRole="header" style={{ fontSize: 15.5, lineHeight: 20, fontWeight: "600" }}>{head.title}</T>
          <T style={[u.small, { color: C.dim }]}>{head.text}</T>
        </View>
      </Rise>
      {plans.map((v, i) => {
        const at = v.account.fetched_at;
        return (
          <Rise key={v.account.id} delay={40 + Math.min(i, 5) * 35}>
            <Panel style={{ gap: 16 }}>
              <View style={u.row}><Who v={v} /><Value v={v} /></View>
              {v.limits.map((l, j) => <LimitBlock key={`${l.id}:${j}`} l={l} color={PROVIDER_COLORS[v.account.provider]} />)}
              {at && read - at > OLD ? <T style={u.tiny}>Last read {since(at, now)}</T> : null}
            </Panel>
          </Rise>
        );
      })}
      {rest.length ? (
        <Rise delay={160}>
          <Panel style={{ padding: 0 }}>
            {rest.map((v, i) => (
              <View key={v.account.id} accessible accessibilityLabel={`${v.name} ${v.detail}. ${v.title}. ${v.note}`} style={[u.row, { padding: 14 }, i > 0 && { borderTopWidth: 1, borderColor: C.hair }]}>
                <Who v={v} dim={v.kind === "reconnect"} />
                <Value v={v} />
              </View>
            ))}
          </Panel>
        </Rise>
      ) : null}
      {plans.length ? (
        <View style={s.legend} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={s.key}><View style={[s.swatch, { backgroundColor: ink(0.8) }]} /><T style={u.tiny}>Used</T></View>
          <View style={s.key}><View style={[s.swatch, { backgroundColor: ink(0.25) }]} /><T style={u.tiny}>Expected by reset</T></View>
          <View style={s.key}><View style={{ width: 2, height: 11, borderRadius: 1, backgroundColor: C.ink }} /><T style={u.tiny}>Time passed</T></View>
        </View>
      ) : null}
    </View>
  );
});

/** The most urgent limit of up to two accounts, above the history. */
export function LimitsPeek({ views, onOpen }: { views: AccountView[]; onOpen: () => void }) {
  const rank = (l: Limit) => (l.runsOut !== null ? l.runsOut : 1e15 - l.used);
  const rows = views
    .filter((v) => v.limits.length)
    .map((v) => ({ v, l: [...v.limits].sort((a, b) => rank(a) - rank(b))[0] }))
    .sort((a, b) => rank(a.l) - rank(b.l))
    .slice(0, 2);
  if (!rows.length) return null;
  return (
    <Block title="Plan limits" right={<Press onPress={() => { haptic.tap(); onOpen(); }} label="View all plan limits" slop={10} style={[u.row, { gap: 2 }]}><T style={[u.small, { color: C.dim }]}>View all</T><Icon name="right" size={12} color={C.dim} /></Press>}>
      <Panel style={{ padding: 0, overflow: "hidden" }}>
        <RowPress onPress={() => { haptic.tap(); onOpen(); }} label="View all plan limits" style={{ padding: 14, gap: 14 }}>
          {rows.map(({ v, l }) => (
            <View key={v.account.id} style={{ gap: 7 }}>
              <View style={u.row}>
                <Mark provider={v.account.provider} size={14} />
                <T style={[u.body, { flex: 1, fontSize: 13.5 }]} numberOfLines={1}>{v.name} <T style={u.small}>{l.label}</T></T>
                <T style={[u.small, { color: C.soft }]}>{l.reset ? "Reset" : `${Math.round(l.used)}%`}</T>
              </View>
              <Meter l={l} color={PROVIDER_COLORS[v.account.provider]} thin />
              <T style={[u.tiny, l.warn && { color: C.warn }]} numberOfLines={1}>{[l.warn || !l.detail ? l.title : "", l.detail].filter(Boolean).join(" · ")}</T>
            </View>
          ))}
        </RowPress>
      </Panel>
    </Block>
  );
}

const s = StyleSheet.create({
  track: { borderRadius: 99, overflow: "hidden", backgroundColor: ink(0.09) },
  now: { position: "absolute", top: -4, bottom: -4, width: 4, marginLeft: -2, borderRadius: 2, borderWidth: 1, borderColor: "#161616", backgroundColor: C.ink },
  logo: { width: 32, height: 32, borderRadius: 10, borderCurve: "continuous", backgroundColor: ink(0.07), alignItems: "center", justifyContent: "center" },
  head: { flexDirection: "row", alignItems: "center", gap: 12, padding: 14, borderRadius: 16, borderCurve: "continuous" },
  headIcon: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  legend: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", columnGap: 14, rowGap: 6, paddingTop: 4 },
  key: { flexDirection: "row", alignItems: "center", gap: 6 },
  swatch: { width: 12, height: 6, borderRadius: 3 },
});
