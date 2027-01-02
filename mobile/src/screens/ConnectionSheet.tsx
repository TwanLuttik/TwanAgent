import { useCallback } from "react";
import { Keyboard, StyleSheet, View } from "react-native";
import { HostList, PreferTailscale } from "../connect";
import { ui } from "../connect/parts";
import { useAction, useConfirm } from "../hooks/useAction";
import { useClient, useClientState } from "../hooks/useClient";
import { useKeyboard } from "../hooks/useKeyboard";
import { Pill, Section, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Fold } from "../ui/Motion";
import { Sheet, SheetScroll } from "../ui/Sheet";
import { alpha, C, GUTTER, mono } from "../ui/theme";

export function ConnectionSheet({ visible, onClose, onLeft }: { visible: boolean; onClose: () => void; onLeft: (told: boolean) => void }) {
  const { hosts } = useClientState();
  const up = hosts.filter((h) => h.phase === "online" || h.phase === "relayed").length;
  const close = useCallback(() => {
    Keyboard.dismiss();
    onClose();
  }, [onClose]);
  return (
    <Sheet open={visible} onClose={close} title="Connection" note={hosts.length ? `${up} of ${hosts.length} ${hosts.length === 1 ? "host" : "hosts"} connected` : undefined} scrolls closable>
      <Content onLeft={onLeft} />
    </Sheet>
  );
}

function Content({ onLeft }: { onLeft: (told: boolean) => void }) {
  const client = useClient();
  const { identity, hosts } = useClientState();
  const keyboard = useKeyboard();
  const { busy, run } = useAction();
  const leave = useConfirm(async () => onLeft(await client.leave()));
  return (
    <>
      <SheetScroll>
        <View style={[ui.cluster, { marginBottom: 16 }]}>
          <View style={s.row}>
            <View style={[ui.well, { backgroundColor: alpha(C.accent, 0.2) }]}><Icon name="shield" size={17} color={C.accentSoft} /></View>
            <View style={{ flex: 1 }}>
              <T style={s.title}>{identity.name || "Your workspace"}</T>
              <T selectable style={[s.sub, { fontFamily: mono, fontSize: 12 }]}>{identity.fingerprint}</T>
            </View>
          </View>
          <View style={[s.row, ui.divider]}>
            <View style={ui.well}><Icon name="phone" size={17} color={C.soft} /></View>
            <View style={{ flex: 1 }}>
              <T style={s.title}>{identity.device || "This device"}</T>
              <T style={s.sub}>Can control captains only</T>
            </View>
          </View>
        </View>
        <Section title="Hosts" count={hosts.length}>
          <Pill icon="refresh" label="Reconnect" busy={!!busy} onPress={() => run("r", () => Promise.race([client.refresh(), new Promise((r) => setTimeout(r, 5000))]))} />
        </Section>
        <HostList />
        <PreferTailscale />
      </SheetScroll>
      <Fold open={!keyboard} style={{ paddingHorizontal: GUTTER, paddingTop: 10, gap: 8 }}>
        <Fold open={leave.phase === "confirm"} gap={8}>
          <T style={[s.sub, { textAlign: "center", color: C.dim }]}>This removes access from this phone. You'll need to pair again.</T>
        </Fold>
        <Pill large icon="leave" tone={leave.phase === "idle" ? "plain" : "danger"} busy={leave.phase === "stopping"} label={leave.phase === "idle" ? "Leave" : "Tap again to leave"} onPress={leave.press} />
      </Fold>
    </>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 11, padding: 12 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
  sub: { fontSize: 13, lineHeight: 18, color: C.muted },
});
