import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Image, PixelRatio, StyleSheet, View, type ViewInstance } from "react-native";
import Svg, { Defs, LinearGradient, Path, RadialGradient, Rect, Stop } from "react-native-svg";
import { AvatarsCovered, currentFrame, stillSprite, useAvatarClock, useCovered, useOnScreen, useSpriteSheet } from "../hooks/useAvatarMotion";
import { useReducedMotion } from "../hooks/useMotion";
import { usePrefs } from "../hooks/usePrefs";
import { CAPTAIN_AVATAR_SIZE, type CaptainAvatarColor } from "../lib/avatar";
import { SHEET_COLS, SHEET_ROWS, spriteCell } from "../lib/avatar-sprite";
import { avatarLayers, DITHER_VIEW, ditherPaths } from "../lib/pixels";
import { css, DITHER_DOT, DITHER_ROWS, type DitherShape, type RGB, type Tint } from "../lib/tint";
import { T } from "./controls";
import { C } from "./theme";

/** Holds the avatars inside still while something covers them. */
export function CoverAvatars({ covered, children }: { covered: boolean; children: ReactNode }) {
  return <AvatarsCovered.Provider value={useCovered(covered)}>{children}</AvatarsCovered.Provider>;
}

const PLAIN = { resizeMode: "stretch", fadeDuration: 0, resizeMethod: "scale" } as const;

/** The whole loop in one image. Playing it only slides the image behind a window. */
function Sheet({ uri, size, on, onLoad, onError }: { uri: string; size: number; on: boolean; onLoad: () => void; onError: () => void }) {
  const [at] = useState(() => {
    const f = currentFrame();
    return { x: new Animated.Value(-(f % SHEET_COLS) * size), y: new Animated.Value(-Math.floor(f / SHEET_COLS) * size) };
  });
  const paint = useCallback(
    (f: number) => {
      at.x.setValue(-(f % SHEET_COLS) * size);
      at.y.setValue(-Math.floor(f / SHEET_COLS) * size);
    },
    [at, size],
  );
  useAvatarClock(on, paint);
  const source = useMemo(() => ({ uri }), [uri]);
  const box = { width: size * SHEET_COLS, height: size * SHEET_ROWS };
  return (
    <View style={{ position: "absolute", left: 0, top: 0, width: size, height: size, overflow: "hidden" }}>
      <Animated.View style={[{ position: "absolute", left: 0, top: 0 }, box, { transform: [{ translateX: at.x }, { translateY: at.y }] }]}>
        <Image {...PLAIN} source={source} style={box} onLoad={onLoad} onError={onError} />
      </Animated.View>
    </View>
  );
}

/** Drawn with paths, should the baked image fail to load. */
function Drawn({ color, seed, size, on }: { color: CaptainAvatarColor; seed: number; size: number; on: boolean }) {
  const [frame, setFrame] = useState(0);
  const paint = useCallback((f: number) => setFrame(f - (f % 4)), []);
  useAvatarClock(on, paint);
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${CAPTAIN_AVATAR_SIZE} ${CAPTAIN_AVATAR_SIZE}`}>
      {avatarLayers(color, seed, on ? frame : 0).map((l) => (
        <Path key={l.fill} d={l.d} fill={l.fill} stroke={l.fill} strokeWidth={0.12} />
      ))}
    </Svg>
  );
}

/**
 * The captain's mark: the desktop's glistening dithered sphere.
 * Without `moving` it rests on the first frame. Offscreen or in the background it holds still.
 */
export const Avatar = memo(function Avatar({ tint, seed, size = 36, moving = false, glow = false }: { tint: Tint; seed: number; size?: number; moving?: boolean; glow?: boolean }) {
  const calm = useReducedMotion();
  const held = usePrefs().stillAvatars;
  const ref = useRef<ViewInstance>(null);
  const color = tint.color;
  const cell = spriteCell(size, PixelRatio.get());
  const plays = moving && !calm && !held;
  const [failed, setFailed] = useState(false);
  const on = useOnScreen(ref, plays);
  const sheet = useSpriteSheet(color, seed, cell, on && !failed);
  const still = useMemo(() => ({ uri: stillSprite(color, seed, cell) }), [color, seed, cell]);
  const fail = useCallback(() => setFailed(true), []);
  const [loaded, setLoaded] = useState<string | null>(null);
  const ready = useCallback(() => setLoaded(sheet), [sheet]);
  const playing = plays ? sheet : null;
  if (!playing && loaded) setLoaded(null);
  return (
    <View ref={ref} collapsable={false} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ width: size, height: size, borderRadius: size / 2 }, glow && { boxShadow: `0 0 0 3px rgba(10,10,10,0.45), 0 4px 18px -2px ${css(tint.a, 0.7)}` }]}>
      {failed ? (
        <Drawn color={color} seed={seed} size={size} on={on} />
      ) : (
        <>
          <Image {...PLAIN} source={still} style={{ width: size, height: size, opacity: playing && loaded === playing ? 0 : 1 }} onError={fail} />
          {playing ? <Sheet key={`${color.id}:${seed}:${size}`} uri={playing} size={size} on={on} onLoad={ready} onError={fail} /> : null}
        </>
      )}
    </View>
  );
});

/** The welcome in an empty chat, as on the desktop. */
export function AvatarWelcome({ tint, seed, title, text }: { tint: Tint; seed: number; title: string; text: string }) {
  return (
    <View style={{ flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 32, paddingBottom: 32, gap: 6 }}>
      <View style={{ marginBottom: 8 }}>
        <Avatar tint={tint} seed={seed} size={64} moving />
      </View>
      <T style={{ fontWeight: "600", textAlign: "center" }}>{title}</T>
      <T style={{ color: C.muted, fontSize: 13.5, lineHeight: 19, textAlign: "center" }}>{text}</T>
    </View>
  );
}

/** Softens the edge where scrolling content meets fixed chrome. */
export const Fade = memo(function Fade({ edge, size = 14 }: { edge: "top" | "bottom"; size?: number }) {
  const top = edge === "top";
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, height: size, [edge]: 0 }}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id={edge} x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={C.canvas} stopOpacity={top ? 1 : 0} />
            <Stop offset="1" stopColor={C.canvas} stopOpacity={top ? 0 : 1} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill={`url(#${edge})`} />
      </Svg>
    </View>
  );
});

/** A wash in the captain's color under a still dither, fading into the canvas. */
export const Backdrop = memo(function Backdrop({ a, b, seed, shape = "tall", wash = 0.3, dots = 0.42, fade = 0.5 }: { a: RGB; b: RGB; seed: number; shape?: DitherShape; wash?: number; dots?: number; fade?: number }) {
  const paths = ditherPaths(seed, shape);
  const rows = DITHER_ROWS[shape];
  const ca = css(a);
  const cb = css(b);
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: "hidden" }]}>
      <Svg width="100%" height="100%" style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id="w" x1="0" y1="0" x2="1" y2="0.4">
            <Stop offset="0" stopColor={ca} stopOpacity={wash} />
            <Stop offset="1" stopColor={cb} stopOpacity={wash * 0.75} />
          </LinearGradient>
          <RadialGradient id="r" cx="12%" cy="35%" rx="60%" ry="80%">
            <Stop offset="0" stopColor={ca} stopOpacity={wash * 0.6} />
            <Stop offset="1" stopColor={ca} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#w)" />
        <Rect width="100%" height="100%" fill="url(#r)" />
      </Svg>
      <Svg width={DITHER_VIEW * DITHER_DOT} height={rows * DITHER_DOT} viewBox={`0 0 ${DITHER_VIEW} ${rows}`} style={{ position: "absolute", right: 0, top: 0 }}>
        <Defs>
          <LinearGradient id="d" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2={DITHER_VIEW} y2="0">
            <Stop offset="0" stopColor={ca} stopOpacity={dots * 0.55} />
            <Stop offset="0.7" stopColor={cb} stopOpacity={dots} />
            <Stop offset="1" stopColor={cb} stopOpacity={dots} />
          </LinearGradient>
        </Defs>
        <Path d={paths.strong} fill="url(#d)" />
        <Path d={paths.soft} fill="url(#d)" opacity={0.66} />
      </Svg>
      <Svg width="100%" height="100%" style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id="f" x1="0" y1="0" x2="0" y2="1">
            <Stop offset={fade} stopColor={C.canvas} stopOpacity={0} />
            <Stop offset="1" stopColor={C.canvas} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#f)" />
      </Svg>
    </View>
  );
});
