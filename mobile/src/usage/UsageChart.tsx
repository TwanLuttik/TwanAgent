import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { tween } from "../hooks/useAnimate";
import { motionReduced } from "../hooks/useMotion";
import { amountLabel, axisLabel, axisMarks, barAt, bucketLabel, chartCeiling, formatTokens, formatUsd, PROVIDER_COLORS, PROVIDER_NAMES, sortUsage, type UsageMetric } from "../lib/usage";
import { haptic } from "../platform/native";
import type { UsageBucket, UsageProvider, UsageReport } from "../protocol/types";
import { Dot, Press, T } from "../ui/controls";
import { C, ink } from "../ui/theme";
import { u } from "./parts";

const H = 150;
const AXIS = 40;

const Bar = memo(function Bar({ bucket, metric, ceiling, order, focus, radius }: { bucket: UsageBucket; metric: UsageMetric; ceiling: number; order: UsageProvider[]; focus: UsageProvider | null; radius: number }) {
  const value = bucket[metric];
  if (value <= 0) return <View style={s.slot}><View style={s.stub} /></View>;
  const height = Math.max(2, (value / ceiling) * H);
  const lit = focus ? (bucket.by_provider[focus]?.[metric] ?? 0) : 0;
  return (
    <View style={s.slot}>
      <View style={[s.bar, { height, borderTopLeftRadius: radius, borderTopRightRadius: radius, backgroundColor: focus ? ink(0.12) : order.some((p) => (bucket.by_provider[p]?.[metric] ?? 0) > 0) ? undefined : PROVIDER_COLORS.other }]}>
        {focus ? (
          <View style={{ height: (lit / value) * height, backgroundColor: PROVIDER_COLORS[focus] }} />
        ) : (
          order.map((p) => {
            const part = bucket.by_provider[p]?.[metric] ?? 0;
            return part > 0 ? <View key={p} style={{ flexGrow: part / value, flexBasis: 0, backgroundColor: PROVIDER_COLORS[p] }} /> : null;
          })
        )}
      </View>
    </View>
  );
});

/** One stacked bar per hour or day. Drag across it or tap a bar to inspect it. */
export const UsageChart = memo(function UsageChart({ report, metric, now, scrub }: { report: UsageReport; metric: UsageMetric; now: number; scrub?: boolean }) {
  const { buckets, range } = report;
  const count = buckets.length;
  const peak = Math.max(0, ...buckets.map((b) => b[metric]));
  const ceiling = chartCeiling(peak) || 1;
  const busiest = buckets.findIndex((b) => b[metric] === peak);
  const [picked, setPicked] = useState<number | null>(scrub && busiest >= 0 ? busiest : null);
  const [focus, setFocus] = useState<UsageProvider | null>(null);
  const [width, setWidth] = useState(0);

  // The stack keeps one order whatever the metric.
  const order = useMemo(() => {
    const ids = new Set<UsageProvider>(report.providers.map((p) => p.provider));
    for (const b of buckets) for (const p of Object.keys(b.by_provider)) ids.add(p as UsageProvider);
    return [...ids];
  }, [report, buckets]);

  const live = useRef({ picked, width, count });
  live.current = { picked, width, count };
  const select = useCallback((i: number | null) => {
    if (i === live.current.picked) return;
    live.current.picked = i;
    if (i !== null) haptic.tap();
    setPicked(i);
  }, []);
  const at = (x: number) => barAt(x, live.current.width, live.current.count);
  const follow = useCallback((x: number) => {
    const i = at(x);
    if (i >= 0) select(i);
  }, [select]);
  const tap = useCallback((x: number) => {
    const i = at(x);
    if (i >= 0) select(i === live.current.picked ? null : i);
  }, [select]);

  const drag = usePanGesture({ runOnJS: true, maxPointers: 1, activeOffsetX: [-6, 6], failOffsetY: [-12, 12], onActivate: (e) => follow(e.x), onUpdate: (e) => follow(e.x) });
  const hold = usePanGesture({ runOnJS: true, maxPointers: 1, activateAfterLongPress: 220, onActivate: (e) => follow(e.x), onUpdate: (e) => follow(e.x) });
  const press = useTapGesture({ runOnJS: true, maxDistance: 10, onActivate: (e) => tap(e.x) });
  const gesture = useCompetingGestures(drag, hold, press);

  const grow = useSharedValue(motionReduced() ? 1 : 0);
  useEffect(() => {
    if (motionReduced()) return;
    grow.value = 0.35;
    grow.value = tween(1, 380);
  }, [metric, grow]);
  const rise = useAnimatedStyle(() => ({ opacity: 0.4 + 0.6 * grow.value, transform: [{ scaleY: grow.value }] }));

  const active = picked !== null ? buckets[picked] : undefined;
  const gap = count > 60 ? 1 : count > 20 ? 2.5 : 10;
  const radius = count > 60 ? 1.5 : count > 20 ? 2.5 : 5;
  const each = count ? width / count : 0;
  const unit = range === "24h" ? "hour" : "day";
  const marks = axisMarks(range, buckets, now);
  const legend = sortUsage(report.providers, metric);

  const step = (d: number) => select(Math.max(0, Math.min(count - 1, (picked ?? count) + d)));
  const said = (b: UsageBucket) => (b.tokens > 0 ? `${formatTokens(b.tokens)} tokens${report.usd > 0 ? ` · ${formatUsd(b.usd)}` : ""}` : "No usage");

  return (
    <View style={{ gap: 10 }}>
      <View style={s.readout} accessibilityLiveRegion="polite">
        {active ? (
          <>
            <T style={[u.small, { color: C.soft }]} numberOfLines={1}>{bucketLabel(range, active.at)}</T>
            <T style={[u.small, { color: C.ink, fontWeight: "600" }]} numberOfLines={1}>{said(active)}</T>
          </>
        ) : peak > 0 ? (
          <>
            <T style={[u.small, { flexShrink: 1 }]} numberOfLines={1}>Peak <T style={[u.small, { color: C.soft }]}>{amountLabel(metric, peak)}</T> · {bucketLabel(range, buckets[busiest].at)}</T>
            <T style={u.small} numberOfLines={1}>Avg {amountLabel(metric, report[metric] / count)}/{unit}</T>
          </>
        ) : (
          <T style={u.small}>No usage</T>
        )}
      </View>

      <View style={{ flexDirection: "row" }}>
        <GestureDetector gesture={gesture}>
          <View
            style={{ flex: 1, height: H }}
            collapsable={false}
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel={`${amountLabel(metric, report[metric])} over time`}
            accessibilityValue={{ text: active ? `${bucketLabel(range, active.at)}, ${said(active)}` : "Swipe up or down to inspect each bar" }}
            accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
            onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
          >
            {[0, 0.5].map((t) => <View key={t} pointerEvents="none" style={[s.grid, { top: t * H }]} />)}
            {active && each > 0 ? <View pointerEvents="none" style={[s.cursor, { left: picked! * each, width: Math.max(2, each) }]} /> : null}
            <Animated.View pointerEvents="none" style={[s.bars, rise]}>
              {buckets.map((b, i) => (
                <View key={b.at} style={{ flex: 1, paddingHorizontal: gap / 2, opacity: active && picked !== i ? 0.4 : 1 }}>
                  <Bar bucket={b} metric={metric} ceiling={ceiling} order={order} focus={focus} radius={radius} />
                </View>
              ))}
            </Animated.View>
          </View>
        </GestureDetector>
        <View style={{ width: AXIS, height: H }} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
          {[1, 0.5, 0].map((t) => (
            <T key={t} maxFontSizeMultiplier={1} numberOfLines={1} adjustsFontSizeToFit style={[s.tick, { top: (1 - t) * H - 7 }]}>{axisLabel(metric, ceiling * t)}</T>
          ))}
        </View>
      </View>

      <View style={{ flexDirection: "row", justifyContent: "space-between", marginRight: AXIS, marginTop: -2 }}>
        {marks.map((m, i) => (
          <T key={i} maxFontSizeMultiplier={1.1} numberOfLines={1} style={[u.tiny, range === "7d" && { flex: 1, textAlign: "center" }]}>{m}</T>
        ))}
      </View>

      <View style={s.legend}>
        {legend.map((p) => {
          const on = focus === p.provider;
          const value = active ? (active.by_provider[p.provider]?.[metric] ?? 0) : p[metric];
          const text = metric === "usd" && !p.priced ? "—" : amountLabel(metric, value);
          return (
            <View key={p.id || p.provider} style={{ opacity: (focus && !on) || (active && value <= 0) ? 0.45 : 1 }}>
            <Press
              selected={on}
              slop={2}
              label={`${p.name || PROVIDER_NAMES[p.provider]}, ${text}`}
              hint="Highlights this provider in the chart"
              onPress={() => {
                haptic.tap();
                setFocus(on ? null : p.provider);
              }}
              style={[s.key, on && { backgroundColor: ink(0.12) }]}
            >
              <Dot color={PROVIDER_COLORS[p.provider]} />
              <T style={[u.small, { color: C.dim }]}>{p.name || PROVIDER_NAMES[p.provider]}</T>
              <T style={[u.small, { color: C.ink, fontWeight: "500" }]}>{text}</T>
            </Press>
            </View>
          );
        })}
      </View>
    </View>
  );
});

const s = StyleSheet.create({
  readout: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, minHeight: 18 },
  grid: { position: "absolute", left: 0, right: 0, height: StyleSheet.hairlineWidth, backgroundColor: ink(0.1) },
  cursor: { position: "absolute", top: 0, bottom: 0, borderRadius: 3, backgroundColor: ink(0.1) },
  bars: { flex: 1, flexDirection: "row", alignItems: "flex-end", transformOrigin: "bottom" },
  slot: { height: H, justifyContent: "flex-end", alignItems: "center" },
  bar: { width: "100%", maxWidth: 40, flexDirection: "column-reverse", overflow: "hidden" },
  stub: { width: "100%", maxWidth: 40, height: 2, borderRadius: 1, backgroundColor: ink(0.1) },
  tick: { position: "absolute", right: 0, left: 4, textAlign: "right", fontSize: 10.5, lineHeight: 14, color: C.muted, fontVariant: ["tabular-nums"] },
  legend: { flexDirection: "row", flexWrap: "wrap", columnGap: 4, rowGap: 4, marginHorizontal: -7 },
  key: { flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 7, borderRadius: 8 },
});
