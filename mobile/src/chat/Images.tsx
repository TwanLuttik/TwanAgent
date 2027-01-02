import { createContext, memo, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { Keyboard, StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { tween, useCycle } from "../hooks/useAnimate";
import { AvatarsCovered, useCovered } from "../hooks/useAvatarMotion";
import { usePicture } from "../hooks/usePicture";
import { fitImage } from "../lib/feed";
import { haptic } from "../platform/native";
import type { ImageRef } from "../protocol/types";
import { Press, T } from "../ui/controls";
import { useOpenDoc } from "../ui/DocLinks";
import { Icon } from "../ui/Icon";
import { alpha, C, ink } from "../ui/theme";
import { hostOf, Lightbox } from "./Lightbox";

type Open = (list: ImageRef[], at: number) => void;
const Viewer = createContext<Open>(() => {});
export const useOpenImages = () => useContext(Viewer);

// Pictures already shown once don't fade in again when scrolled back to.
const shown = new Set<string>();

function FadeIn({ id, uri }: { id: string; uri: string }) {
  const v = useSharedValue(shown.has(id) ? 1 : 0);
  const source = useMemo(() => ({ uri }), [uri]);
  const fade = useAnimatedStyle(() => ({ opacity: v.value }));
  return (
    <Animated.Image
      source={source}
      resizeMode="cover"
      fadeDuration={0}
      onLoad={() => {
        shown.add(id);
        v.value = tween(1, 200);
      }}
      style={[StyleSheet.absoluteFill, fade]}
    />
  );
}

function Waiting() {
  const v = useCycle(800, true, true);
  const fade = useAnimatedStyle(() => ({ opacity: 1 - 0.6 * v.value }));
  return (
    <Animated.View style={fade}>
      <Icon name="image" size={20} color={C.faint} weight={1.5} />
    </Animated.View>
  );
}

const Thumb = memo(function Thumb({ img, max, tall, tile, onOpen }: { img: ImageRef; max: number; tall: number; tile?: boolean; onOpen: () => void }) {
  const { pic, failed, retry } = usePicture(img);
  const box = tile ? { width: max, height: Math.round(max * 0.7) } : fitImage(img.width || pic?.width || 0, img.height || pic?.height || 0, max, tall);
  return (
    <Press
      onPress={failed ? retry : onOpen}
      role="imagebutton"
      slop={2}
      scale={0.97}
      label={failed ? "Image didn't load. Try again" : `Open ${img.url ? `screenshot of ${hostOf(img.url)}` : img.name || "image"}`}
      style={[s.thumb, box]}
    >
      {pic ? (
        <FadeIn id={img.id} uri={pic.uri} />
      ) : failed ? (
        <View style={s.center}>
          <Icon name="refresh" size={16} color={C.muted} />
          <T style={s.small}>Tap to retry</T>
        </View>
      ) : (
        <Waiting />
      )}
      {img.url && pic && !tile ? (
        <View style={s.caption} pointerEvents="none">
          <T style={s.captionText} numberOfLines={1}>{hostOf(img.url)}</T>
        </View>
      ) : null}
    </Press>
  );
});

/** Pictures in the chat. Tap one to see it full screen. */
export function Images({ images, right, small }: { images: ImageRef[]; right?: boolean; small?: boolean }) {
  const open = useContext(Viewer);
  const openDoc = useOpenDoc();
  const win = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const pics = useMemo(() => images.filter((i) => !i.file), [images]);
  const files = images.filter((i) => i.file);
  if (!images.length) return null;
  const room = Math.min(width || win.width - 64, 520);
  const many = pics.length > 1;
  const visible = pics.slice(0, 6);
  const cols = pics.length === 3 || pics.length > 4 ? 3 : 2;
  const max = many ? Math.floor((room - 6 * (cols - 1)) / cols) : Math.min(room, small ? 260 : 420);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ alignSelf: "stretch", gap: 6, alignItems: right ? "flex-end" : "flex-start" }}>
      {pics.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: right ? "flex-end" : "flex-start" }}>
          {visible.map((img, i) => (
            <View key={img.id + i}>
              <Thumb img={img} max={max} tall={small ? 200 : 280} tile={many} onOpen={() => { haptic.tap(); open(pics, i); }} />
              {i === visible.length - 1 && pics.length > visible.length ? (
                <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.more]}><T style={{ fontWeight: "700", fontSize: 18 }}>+{pics.length - visible.length}</T></View>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {files.map((f, i) => f.doc_id && openDoc ? (
        <Press key={f.id + i} outer={{ maxWidth: "86%" }} style={[s.file, s.doc]} role="link" label={`Open ${f.name || "document"}`} onPress={() => openDoc({ id: f.doc_id!, name: f.name || "Document", ...(f.member_id ? { member_id: f.member_id } : {}) })}>
          <View style={s.docMark}><Icon name="doc" size={15} color={C.accentSoft} /></View>
          <View style={{ flexShrink: 1 }}>
            <T style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "500" }} numberOfLines={1} ellipsizeMode="middle">{f.name || "Document"}</T>
            <T style={[s.small, { fontSize: 11.5, lineHeight: 15 }]}>Tap to read</T>
          </View>
          <Icon name="right" size={13} color={C.faint} weight={2.3} />
        </Press>
      ) : (
        <View key={f.id + i} style={s.file}>
          <Icon name="file" size={14} color={C.muted} />
          <T style={{ fontSize: 13, lineHeight: 18, color: C.soft, flexShrink: 1 }} numberOfLines={1} ellipsizeMode="middle">{f.name || "File"}</T>
        </View>
      ))}
    </View>
  );
}

/** Holds the full-screen viewer above the chat. */
export function ImageViewer({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<{ list: ImageRef[]; at: number } | null>(null);
  const covered = useCovered(!!open);
  const show = useCallback<Open>((list, at) => {
    Keyboard.dismiss();
    setOpen({ list, at });
  }, []);
  const close = useCallback(() => setOpen(null), []);
  return (
    <Viewer.Provider value={show}>
      <AvatarsCovered.Provider value={covered}>{children}</AvatarsCovered.Provider>
      {open ? <Lightbox list={open.list} start={open.at} onClose={close} /> : null}
    </Viewer.Provider>
  );
}

const s = StyleSheet.create({
  thumb: { borderRadius: 12, overflow: "hidden", backgroundColor: C.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: ink(0.18), alignItems: "center", justifyContent: "center" },
  center: { alignItems: "center", gap: 6 },
  small: { fontSize: 12, lineHeight: 16, color: C.muted, fontVariant: ["tabular-nums"] },
  caption: { position: "absolute", left: 6, bottom: 6, maxWidth: "80%", paddingHorizontal: 7, paddingVertical: 2, borderRadius: 7, backgroundColor: "rgba(0,0,0,0.65)" },
  captionText: { fontSize: 11, lineHeight: 15, color: "#fff" },
  more: { borderRadius: 12, backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center" },
  file: { flexDirection: "row", alignItems: "center", gap: 7, maxWidth: "86%", paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10, backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair },
  doc: { maxWidth: "100%", gap: 9, paddingLeft: 7, paddingRight: 10, borderRadius: 12, backgroundColor: ink(0.07), borderColor: ink(0.12) },
  docMark: { width: 30, height: 30, borderRadius: 8, backgroundColor: alpha(C.accent, 0.18), alignItems: "center", justifyContent: "center" },
});
