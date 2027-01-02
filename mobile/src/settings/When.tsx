import { memo, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewInstance } from "react-native";
import { useReducedMotion } from "../hooks/useMotion";
import { addDays, localDate, MAX_EVERY, MIN_EVERY, monthGrid, parseDate, parseTime, timeKey, tomorrowDate, WEEKDAYS, type TriggerForm } from "../lib/triggers";
import { haptic } from "../platform/native";
import { Press, Rise, T } from "../ui/controls";
import { Segments } from "../usage/parts";
import { C, ink } from "../ui/theme";
import { Chip, IconAction, st } from "./parts";

const CELL = 38;
const SEEN = 5;
const two = (n: number) => String(n).padStart(2, "0");

/** A snapping column of numbers. */
const Wheel = memo(function Wheel({ label, count, value, onChange }: { label: string; count: number; value: number; onChange: (n: number) => void }) {
  const ref = useRef<ScrollViewInstance>(null);
  const calm = useReducedMotion();
  const [at, setAt] = useState(value);
  const shown = useRef(value);
  const start = useRef(value);
  const touching = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(onChange);
  latest.current = onChange;

  const go = (n: number, animated = !calm) => ref.current?.scrollTo({ y: n * CELL, animated });
  useEffect(() => {
    const t = setTimeout(() => go(start.current, false), 0);
    return () => {
      clearTimeout(t);
      if (settle.current) clearTimeout(settle.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (value === shown.current || touching.current) return;
    shown.current = value;
    setAt(value);
    go(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const index = (e: NativeSyntheticEvent<NativeScrollEvent>) => Math.max(0, Math.min(count - 1, Math.round(e.nativeEvent.contentOffset.y / CELL)));
  const commit = (n: number) => {
    if (settle.current) clearTimeout(settle.current);
    touching.current = false;
    shown.current = n;
    setAt(n);
    latest.current(n);
  };
  const step = (d: number) => {
    const n = Math.max(0, Math.min(count - 1, shown.current + d));
    go(n);
    commit(n);
  };

  return (
    <View
      style={{ width: 84, height: CELL * SEEN }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: two(at) }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => step(e.nativeEvent.actionName === "increment" ? 1 : -1)}
    >
      <ScrollView
        ref={ref}
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        snapToInterval={CELL}
        decelerationRate="fast"
        contentOffset={{ x: 0, y: start.current * CELL }}
        contentContainerStyle={{ paddingVertical: CELL * 2 }}
        scrollEventThrottle={32}
        onScrollBeginDrag={() => (touching.current = true)}
        onScroll={(e) => {
          if (!touching.current) return;
          const n = index(e);
          if (n === shown.current) return;
          shown.current = n;
          setAt(n);
          haptic.tap();
        }}
        onScrollEndDrag={(e) => {
          const n = index(e);
          // A slow release has no momentum phase.
          settle.current = setTimeout(() => commit(n), 120);
        }}
        onMomentumScrollBegin={() => settle.current && clearTimeout(settle.current)}
        onMomentumScrollEnd={(e) => touching.current && commit(index(e))}
      >
        {Array.from({ length: count }, (_, i) => {
          const far = Math.abs(i - at);
          return (
            <Pressable key={i} style={s.cell} onPress={() => { haptic.tap(); go(i); commit(i); }}>
              <T maxFontSizeMultiplier={1.1} style={[s.digit, { opacity: far === 0 ? 1 : far === 1 ? 0.5 : 0.22 }]}>{two(i)}</T>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
});

const TIMES = ["08:00", "09:00", "12:00", "17:00"];

export function TimePicker({ value, onChange }: { value: string; onChange: (t: string) => void }) {
  const t = parseTime(value) ?? { h: 9, m: 0 };
  const now = useRef(t);
  now.current = t;
  return (
    <View style={{ gap: 10 }}>
      <View style={s.wheels}>
        <View pointerEvents="none" style={s.band} />
        <Wheel label="Hour" count={24} value={t.h} onChange={(h) => h !== now.current.h && onChange(timeKey(h, now.current.m))} />
        <T style={s.digit}>:</T>
        <Wheel label="Minute" count={60} value={t.m} onChange={(m) => m !== now.current.m && onChange(timeKey(now.current.h, m))} />
      </View>
      <View style={s.quick}>
        {TIMES.map((x) => <Chip key={x} label={x} on={x === value} onPress={() => onChange(x)} />)}
      </View>
    </View>
  );
}

export function DatePicker({ value, onChange }: { value: string; onChange: (d: string) => void }) {
  const today = localDate(new Date());
  const first = parseDate(value) ?? parseDate(today)!;
  const [month, setMonth] = useState({ y: first.y, m: first.m, dir: 0 });
  const now = parseDate(today)!;
  const back = month.y * 12 + month.m > now.y * 12 + now.m;
  const move = (d: number) => {
    haptic.tap();
    const n = month.y * 12 + month.m - 1 + d;
    setMonth({ y: Math.floor(n / 12), m: (n % 12) + 1, dir: d });
  };
  const jump = (d: string) => {
    const p = parseDate(d)!;
    setMonth({ y: p.y, m: p.m, dir: 0 });
    onChange(d);
  };
  const title = new Date(month.y, month.m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  return (
    <View style={{ gap: 8 }}>
      <View style={[s.quick, { justifyContent: "flex-start" }]}>
        <Chip label="Today" on={value === today} onPress={() => jump(today)} />
        <Chip label="Tomorrow" on={value === tomorrowDate()} onPress={() => jump(tomorrowDate())} />
        <Chip label="In a week" on={value === addDays(today, 7)} onPress={() => jump(addDays(today, 7))} />
      </View>
      <View style={st.line}>
        <T style={[st.title, { flex: 1, paddingLeft: 4 }]} accessibilityLiveRegion="polite">{title}</T>
        <IconAction icon="back" label="Previous month" disabled={!back} onPress={() => move(-1)} />
        <IconAction icon="right" label="Next month" onPress={() => move(1)} />
      </View>
      <View style={s.week}>
        {WEEKDAYS.map((w) => <T key={w.value} style={s.weekday}>{w.label.slice(0, 2)}</T>)}
      </View>
      <Rise key={`${month.y}-${month.m}`} from={0} x={month.dir * 16} skip={!month.dir}>
        {monthGrid(month.y, month.m).map((week, i) => (
          <View key={i} style={s.week}>
            {week.map((d, j) => {
              if (!d) return <View key={j} style={s.dayBox} />;
              const on = d === value;
              const past = d < today;
              return (
                <Pressable key={j} style={s.dayBox} disabled={past} accessibilityRole="button" accessibilityLabel={d} accessibilityState={{ selected: on, disabled: past }} onPress={() => { haptic.tap(); onChange(d); }}>
                  <View style={[s.day, on && { backgroundColor: C.ink }]}>
                    <T maxFontSizeMultiplier={1.2} style={[s.dayText, d === today && { color: C.accentSoft, fontWeight: "700" }, past && { color: ink(0.22) }, on && { color: C.canvas, fontWeight: "700" }]}>{Number(d.slice(8))}</T>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
      </Rise>
    </View>
  );
}

export function DayPicker({ value, onChange }: { value: string; onChange: (d: string) => void }) {
  return (
    <View style={s.week} accessibilityRole="radiogroup" accessibilityLabel="Day">
      {WEEKDAYS.map((w) => {
        const on = w.value === value;
        return (
          <Press key={w.value} role="radio" state={{ checked: on }} label={w.label} slop={2} outer={{ flex: 1 }} style={[s.dow, on && { backgroundColor: C.ink }]} onPress={() => { haptic.tap(); onChange(w.value); }}>
            <T maxFontSizeMultiplier={1.1} style={[s.dayText, { fontSize: 13, color: on ? C.canvas : C.soft, fontWeight: on ? "700" : "500" }]}>{w.label.slice(0, 2)}</T>
          </Press>
        );
      })}
    </View>
  );
}

const SPANS: [number, "m" | "h"][] = [[15, "m"], [30, "m"], [1, "h"], [2, "h"], [6, "h"], [12, "h"]];

export function IntervalPicker({ form, onChange }: { form: TriggerForm; onChange: (p: Partial<TriggerForm>) => void }) {
  const [text, setText] = useState(String(form.count || ""));
  const min = form.unit === "m" ? MIN_EVERY : 1;
  const max = form.unit === "m" ? MAX_EVERY : MAX_EVERY / 60;
  const by = form.unit === "m" ? 5 : 1;
  const set = (count: number, unit = form.unit) => {
    setText(String(count));
    onChange({ count, unit });
  };
  return (
    <View style={{ gap: 12 }}>
      <View style={[st.line, { gap: 10 }]}>
        <T style={[st.body, { color: C.dim }]}>Every</T>
        <View style={s.stepper}>
          <IconAction icon="minus" label="Less" disabled={form.count <= min} onPress={() => { haptic.tap(); set(Math.max(min, form.count - by)); }} />
          <TextInput
            accessibilityLabel="Every"
            keyboardType="number-pad"
            keyboardAppearance="dark"
            selectionColor={C.accentSoft}
            selectTextOnFocus
            maxLength={5}
            value={text}
            onChangeText={(v) => {
              const digits = v.replace(/\D/g, "");
              setText(digits);
              onChange({ count: Number(digits) || 0 });
            }}
            style={s.amount}
          />
          <IconAction icon="plus" label="More" disabled={form.count >= max} onPress={() => { haptic.tap(); set(Math.min(max, form.count + by)); }} />
        </View>
        <Segments<"m" | "h"> label="Unit" style={{ flex: 1 }} value={form.unit} items={[{ id: "m", label: "min" }, { id: "h", label: "hours" }]} onChange={(unit) => set(unit === "m" ? Math.max(MIN_EVERY, form.count < 5 ? 30 : form.count) : Math.min(MAX_EVERY / 60, form.count > 24 ? 1 : Math.max(1, form.count)), unit)} />
      </View>
      <View style={[s.quick, { justifyContent: "flex-start" }]}>
        {SPANS.map(([n, u]) => <Chip key={`${n}${u}`} label={`${n}${u}`} on={form.count === n && form.unit === u} onPress={() => set(n, u)} />)}
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  wheels: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 },
  band: { position: "absolute", left: 24, right: 24, top: CELL * 2, height: CELL, borderRadius: 11, backgroundColor: ink(0.09) },
  cell: { height: CELL, alignItems: "center", justifyContent: "center" },
  digit: { fontSize: 22, lineHeight: 28, fontWeight: "600", fontVariant: ["tabular-nums"] },
  quick: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  week: { flexDirection: "row", gap: 0 },
  weekday: { flex: 1, textAlign: "center", fontSize: 12, lineHeight: 16, color: C.muted, fontWeight: "600" },
  dayBox: { flex: 1, height: 40, alignItems: "center", justifyContent: "center" },
  day: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  dayText: { fontSize: 14.5, lineHeight: 19, fontVariant: ["tabular-nums"] },
  dow: { height: 38, marginHorizontal: 2, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: ink(0.07) },
  stepper: { flexDirection: "row", alignItems: "center", height: 40, paddingHorizontal: 3, borderRadius: 12, backgroundColor: ink(0.07) },
  amount: { width: 52, textAlign: "center", color: C.ink, fontSize: 16, fontWeight: "600", fontVariant: ["tabular-nums"], paddingVertical: 0 },
});
