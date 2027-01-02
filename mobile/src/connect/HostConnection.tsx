import { useState } from "react";
import { Keyboard, StyleSheet, Switch, View } from "react-native";
import type { HostAddress, HostPhase, HostView } from "../client/types";
import { useClient, useClientState } from "../hooks/useClient";
import { explain } from "../lib/errors";
import { haptic } from "../platform/native";
import { Dot, Pill, Rise, RowPress, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Fold, Turn } from "../ui/Motion";
import { C, mono } from "../ui/theme";
import { AddressField, AddressHint, networkIcon, ui } from "./parts";

const COLOR: Record<HostPhase, string> = { online: C.ok, relayed: C.accentSoft, connecting: C.muted, offline: C.err };

export function hostStatus(h: HostView): string {
  return h.phase === "online" ? "Connected" : h.phase === "relayed" ? `Via ${h.via}` : h.phase === "connecting" ? "Connecting" : "Offline";
}

/** Every host with how it's reached. Tapping one opens its addresses. */
export function HostList({ start }: { start?: string }) {
  const { hosts } = useClientState();
  const [open, setOpen] = useState<string | null>(start ?? null);
  return (
    <View style={ui.cluster}>
      {hosts.length ? null : <T style={[s.sub, { padding: 14 }]}>No hosts yet.</T>}
      {hosts.map((h, i) => (
        <View key={h.host.id} style={i > 0 && ui.divider}>
          <HostRow h={h} open={open === h.host.id} onToggle={() => { haptic.tap(); setOpen(open === h.host.id ? null : h.host.id); }} />
        </View>
      ))}
    </View>
  );
}

export function HostRow({ h, open, onToggle }: { h: HostView; open: boolean; onToggle: () => void }) {
  const line = h.route ? `${h.route.network} · ${h.route.address}` : h.phase === "offline" || h.phase === "relayed" ? h.error : undefined;
  return (
    <View>
      <RowPress onPress={onToggle} label={`${h.host.name}, ${hostStatus(h)}${line ? `, ${line}` : ""}`} hint="Shows addresses" state={{ expanded: open }} style={[s.row, s.pad]}>
        <View style={ui.well}><Icon name={h.host.kind === "desktop" ? "desktop" : "server"} size={17} color={C.soft} /></View>
        <View style={{ flex: 1 }}>
          <T style={s.title} numberOfLines={1}>{h.host.name}</T>
          {line ? <T style={s.sub} numberOfLines={open ? undefined : h.route ? 1 : 3}>{line}</T> : null}
        </View>
        <View style={[s.row, { gap: 6, maxWidth: 120 }]}>
          <Dot color={COLOR[h.phase]} pulse={h.phase === "connecting"} />
          <T style={[s.sub, { color: h.phase === "offline" ? C.err : C.dim, flexShrink: 1 }]} numberOfLines={1}>{hostStatus(h)}</T>
        </View>
        <Turn on={open} icon="down" to={180} size={13} color={C.faint} />
      </RowPress>
      <Fold open={open}><HostAddresses h={h} /></Fold>
    </View>
  );
}

/** A host's known addresses, with adding and removing the user's own. */
export function HostAddresses({ h }: { h: HostView }) {
  const client = useClient();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const add = async () => {
    if (!text.trim()) return;
    try {
      await client.addAddress(h.host.id, text);
      haptic.light();
      Keyboard.dismiss();
      setText("");
      setError("");
    } catch (e) {
      haptic.error();
      setError(explain(e));
    }
  };
  return (
    <View style={s.detail}>
      {h.addresses.length ? h.addresses.map((a) => <AddressRow key={a.url} a={a} active={h.route?.url === a.url} onRemove={() => client.removeAddress(h.host.id, a.url)} />) : <T style={s.sub}>No direct address yet.</T>}
      <View style={ui.row}>
        <AddressField
          style={{ flex: 1, fontSize: 14 }}
          accessibilityLabel={`Add a Tailscale address for ${h.host.name}`}
          placeholder="Add Tailscale address"
          returnKeyType="done"
          value={text}
          onChangeText={(t) => {
            setText(t);
            setError("");
          }}
          onSubmitEditing={add}
        />
        <Pill label="Add" icon="plus" tone={text.trim() ? "solid" : "plain"} disabled={!text.trim()} onPress={add} />
      </View>
      {error ? <Rise from={3}><T accessibilityRole="alert" style={[s.sub, { color: C.err }]}>{error}</T></Rise> : <AddressHint text={text} idle="Only changes where this phone looks. The host still has to prove it's the same one." />}
    </View>
  );
}

function AddressRow({ a, active, onRemove }: { a: HostAddress; active: boolean; onRemove: () => void }) {
  return (
    <View style={[ui.row, { minHeight: 40 }]}>
      <Icon name={networkIcon(a.network)} size={15} color={active ? C.ok : C.muted} />
      <View style={{ flex: 1 }}>
        <T selectable style={{ fontFamily: mono, fontSize: 12.5, lineHeight: 17 }}>{a.address}</T>
        <T style={s.sub}>{a.network}{active ? <T style={[s.sub, { color: C.ok }]}> · In use</T> : null}{a.manual ? " · Added by you" : ""}</T>
      </View>
      {a.manual ? <Pill icon="trash" a11y={`Remove ${a.address}`} onPress={() => { haptic.light(); onRemove(); }} /> : null}
    </View>
  );
}

export function PreferTailscale({ flush }: { flush?: boolean }) {
  const client = useClient();
  const { preferTailscale } = useClientState();
  return (
    <View style={[ui.cluster, s.row, s.pad, { marginTop: flush ? 0 : 12 }]}>
      <View style={ui.well}><Icon name="shield" size={17} color={C.soft} /></View>
      <View style={{ flex: 1 }}>
        <T style={s.title}>Prefer Tailscale</T>
        <T style={s.sub}>Try Tailscale first and switch to it when it's available.</T>
      </View>
      <Switch accessibilityLabel="Prefer Tailscale" value={preferTailscale} onValueChange={(on) => client.setPreferTailscale(on)} trackColor={{ true: C.accent, false: C.node }} ios_backgroundColor={C.node} />
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 11 },
  pad: { paddingHorizontal: 12, paddingVertical: 12, minHeight: 60 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
  sub: { fontSize: 13, lineHeight: 18, color: C.muted },
  detail: { gap: 8, marginHorizontal: 12, paddingTop: 10, paddingBottom: 14, borderTopWidth: StyleSheet.hairlineWidth * 2, borderColor: C.hair },
});
