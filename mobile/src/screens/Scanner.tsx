import { CameraView, useCameraPermissions } from "expo-camera";
import { useEffect, useRef, useState } from "react";
import { Linking, Modal, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptic } from "../platform/native";
import { isPairingLink } from "../protocol/link";
import { Empty, Pill, Rise, T } from "../ui/controls";
import { RoundButton } from "../ui/Header";
import { C } from "../ui/theme";

export function Scanner({ onClose, onScan }: { onClose: () => void; onScan: (link: string) => void }) {
  const [perm, request] = useCameraPermissions();
  const insets = useSafeAreaInsets();
  const done = useRef(false);
  const [wrong, setWrong] = useState(false);
  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain && perm.status === "undetermined") void request();
  }, [perm, request]);
  return (
    <Modal animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: "#000", justifyContent: "center" }}>
        {perm?.granted ? (
          <>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                if (done.current) return;
                if (!isPairingLink(data)) {
                  if (!wrong) haptic.warn();
                  return setWrong(true);
                }
                done.current = true;
                haptic.success();
                onScan(data);
              }}
            />
            <View pointerEvents="none" style={{ alignItems: "center", gap: 24 }}>
              <View style={[s.frame, wrong && { borderColor: C.warn }]} />
              <Rise key={String(wrong)}><T style={[s.hint, wrong && { color: C.warn }]}>{wrong ? "That isn't a TwanAgent pairing code" : "Point at the code on your computer"}</T></Rise>
            </View>
          </>
        ) : perm ? (
          <Empty icon="qr" title="Camera access is off" text="Allow the camera to scan a pairing code, or paste the link instead.">
            <Pill tone="solid" label={perm.canAskAgain ? "Allow camera" : "Open Settings"} onPress={() => (perm.canAskAgain ? request() : Linking.openSettings())} />
          </Empty>
        ) : null}
        <View style={{ position: "absolute", top: insets.top + 10, right: 16 }}>
          <RoundButton icon="close" label="Close scanner" onPress={onClose} />
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  frame: { width: 250, height: 250, borderRadius: 28, borderWidth: 3, borderColor: "rgba(255,255,255,0.9)" },
  hint: { color: C.ink, backgroundColor: "rgba(0,0,0,0.6)", paddingHorizontal: 14, paddingVertical: 7, borderRadius: 99, overflow: "hidden", fontSize: 14 },
});
