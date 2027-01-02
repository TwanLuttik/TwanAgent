import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { Children, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Alert, BackHandler, Keyboard, Platform, Pressable, RefreshControl, StyleSheet, Switch, TextInput, View, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";
import { KeyboardAwareScrollView, type KeyboardAwareScrollViewRef } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ModelPicker, type ModelChoice } from "../chat/ModelPicker";
import { ui } from "../connect/parts";
import type { ModelControls } from "../hooks/useModelSettings";
import { findModel } from "../lib/models";
import { haptic } from "../platform/native";
import type { ModelGroup } from "../protocol/types";
import { Fade } from "../ui/Avatar";
import { Field, Pill, Press, Rise, RowPress, T } from "../ui/controls";
import { BackButton, Header } from "../ui/Header";
import { Icon, type IconName } from "../ui/Icon";
import { KeyboardGap } from "../ui/KeyboardGap";
import { Bone, Fold, Shimmer } from "../ui/Motion";
import { Sheet, SheetScroll } from "../ui/Sheet";
import { alpha, C, GUTTER, ink, mono } from "../ui/theme";

// ---------- asking ----------

type Ask = { title: string; text?: string; yes: string; no?: string; danger?: boolean };

/** A native confirmation. Resolves true when accepted. */
export function confirm({ title, text, yes, no = "Cancel", danger }: Ask): Promise<boolean> {
  haptic.warn();
  return new Promise((done) =>
    Alert.alert(title, text, [
      { text: no, style: "cancel", onPress: () => done(false) },
      { text: yes, style: danger ? "destructive" : "default", onPress: () => done(true) },
    ], { cancelable: true, onDismiss: () => done(false) }),
  );
}

export const confirmDiscard = () => confirm({ title: "Discard changes?", text: "What you changed here hasn't been saved.", yes: "Discard", no: "Keep editing", danger: true });

/**
 * Asks before leaving a screen with unsaved changes. `leave` goes back without
 * asking, for after a save.
 */
export function useLeaveGuard(dirty: boolean) {
  const nav = useNavigation();
  const [free, setFree] = useState(false);
  usePreventRemove(dirty && !free, ({ data }) => {
    Keyboard.dismiss();
    void confirmDiscard().then((ok) => ok && nav.dispatch(data.action));
  });
  useEffect(() => {
    if (free && nav.canGoBack()) nav.goBack();
  }, [free, nav]);
  return useCallback(() => {
    Keyboard.dismiss();
    setFree(true);
  }, []);
}

// ---------- model picking ----------

type Picking = { controls: ModelControls; running?: boolean; choice?: ModelChoice };
type PickerHost = { open: (key: string) => void; put: (key: string, p: Picking | null) => void };
const PickerContext = createContext<PickerHost>({ open: () => {}, put: () => {} });

/** Lets a row anywhere on the page open the model picker above it. */
export function usePicker(key: string, p: Picking | null) {
  const { put, open } = useContext(PickerContext);
  useEffect(() => put(key, p));
  useEffect(() => () => put(key, null), [key, put]);
  return useCallback(() => {
    Keyboard.dismiss();
    open(key);
  }, [open, key]);
}

const noop = () => {};
/** Controls for choosing just a model from a known list. */
export function choiceControls(groups: ModelGroup[], model: string, pick: (id: string) => void): ModelControls {
  return { now: { model, effort: "", context_window: null, provider: findModel(groups, model)?.group.id ?? "" }, groups, loadError: "", error: "", clearError: noop, saving: false, reload: noop, change: (c) => pick(c.model) };
}

/** Holds a page's save bar above the keyboard, wherever the edited field is. */
const DockContext = createContext<((bar: ReactNode) => void) | null>(null);

// ---------- page ----------

type PageProps = {
  title: string;
  sub?: string;
  backTo?: string;
  onBack: () => void;
  backdrop?: ReactNode;
  lead?: ReactNode;
  right?: ReactNode;
  banner?: ReactNode;
  /** Fixed under the content, above the keyboard. */
  foot?: ReactNode;
  centered?: boolean;
  refresh?: { on: boolean; run: () => void };
  scroller?: RefObject<KeyboardAwareScrollViewRef | null>;
  /** Opens scrolled to the end, for demo screenshots. */
  end?: boolean;
  /** Opens this picker at once, for demo screenshots. */
  picking?: string;
  onLock?: (locked: boolean) => void;
  children: ReactNode;
};

export function Page({ title, sub, backTo, onBack, backdrop, lead, right, banner, foot: fixed, centered, refresh, scroller, end, picking, onLock, children }: PageProps) {
  const insets = useSafeAreaInsets();
  const own = useRef<KeyboardAwareScrollViewRef>(null);
  const ref = scroller ?? own;
  const [room, setRoom] = useState(500);
  const pickers = useRef(new Map<string, Picking>());
  const [shown, setShown] = useState<string | null>(picking ?? null);
  const [last, setLast] = useState<string | null>(picking ?? null);
  const [, bump] = useState(0);
  const active = useRef(shown);
  active.current = shown;
  const host = useMemo<PickerHost>(() => ({
    open: (key) => {
      setShown(key);
      setLast(key);
    },
    put: (key, p) => {
      const had = pickers.current.has(key);
      if (p) pickers.current.set(key, p);
      else pickers.current.delete(key);
      if (active.current === key && (p || had)) bump((n) => n + 1);
    },
  }), []);
  const close = useCallback(() => setShown(null), []);
  const picker = last ? pickers.current.get(last) : undefined;
  const open = !!shown && !!picker;

  useEffect(() => {
    onLock?.(open);
  }, [open, onLock]);

  // The page may first show a skeleton, before it knows what to open.
  useEffect(() => {
    if (picking) host.open(picking);
  }, [picking, host]);

  const [docked, setDocked] = useState<ReactNode>(null);
  const foot = fixed ?? docked;

  const jumped = useRef(false);
  const lift = Math.max(insets.bottom - 8, 8);

  return (
    <PickerContext.Provider value={host}>
      <View style={{ flex: 1, backgroundColor: C.canvas }}>
        <Header back={<BackButton onPress={onBack} to={backTo} />} backdrop={backdrop} lead={lead} title={title} sub={sub} right={right} />
        {banner}
        <View style={{ flex: 1 }} onLayout={(e) => setRoom(e.nativeEvent.layout.height - lift - 8)}>
        <View style={{ flex: 1 }}>
          <KeyboardAwareScrollView
            ref={ref}
            style={{ flex: 1 }}
            // Room for buttons that sit under a field.
            bottomOffset={foot ? 96 : 84}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            indicatorStyle="white"
            onContentSizeChange={end ? () => {
              if (jumped.current) return;
              setTimeout(() => {
                jumped.current = true;
                ref.current?.scrollToEnd({ animated: false });
              }, 500);
            } : undefined}
            refreshControl={refresh ? <RefreshControl refreshing={refresh.on} onRefresh={refresh.run} tintColor={C.muted} colors={[C.accentSoft]} progressBackgroundColor={C.raised} /> : undefined}
            contentContainerStyle={[{ flexGrow: 1, paddingHorizontal: GUTTER, paddingTop: 8, paddingBottom: foot ? 20 : insets.bottom + 28, gap: 22 }, centered && { justifyContent: "center", paddingBottom: insets.bottom + 60 }]}
          >
            <DockContext.Provider value={setDocked}>{children}</DockContext.Provider>
          </KeyboardAwareScrollView>
          <Fade edge="top" size={10} />
          {foot ? <Fade edge="bottom" /> : null}
        </View>
        {foot ? (
          <>
            <View style={s.foot}>{foot}</View>
            <KeyboardGap />
          </>
        ) : null}
        {picker ? <PickerLayer picker={picker} open={open} room={room} lift={lift} onClose={close} /> : null}
        </View>
      </View>
    </PickerContext.Provider>
  );
}

function PickerLayer({ picker, open, room, lift, onClose }: { picker: Picking; open: boolean; room: number; lift: number; onClose: () => void }) {
  useEffect(() => {
    if (!open || Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [open, onClose]);
  return <ModelPicker controls={picker.controls} open={open} running={!!picker.running} room={room} lift={lift} choice={picker.choice} onClose={onClose} />;
}

// ---------- groups and rows ----------

export const Intro = ({ children }: { children: ReactNode }) => <T style={[st.small, { color: C.dim, marginBottom: -6 }]}>{children}</T>;

export function Group({ title, text, right, children, bare, delay = 0 }: { title?: string; text?: string; right?: ReactNode; children?: ReactNode; /** Leaves the children unboxed. */ bare?: boolean; delay?: number }) {
  const rows = Children.toArray(children);
  return (
    <Rise delay={delay} style={{ gap: 8 }}>
      {title || text || right ? (
        <View style={s.groupHead}>
          <View style={{ flex: 1, gap: 2 }}>
            {title ? <T accessibilityRole="header" style={st.kicker}>{title}</T> : null}
            {text ? <T style={st.small}>{text}</T> : null}
          </View>
          {right}
        </View>
      ) : null}
      {!rows.length ? null : bare ? children : (
        <View style={ui.cluster}>
          {rows.map((r, i) => <View key={(r as { key?: string }).key ?? i} style={i > 0 && ui.divider}>{r}</View>)}
        </View>
      )}
    </Rise>
  );
}

export function Well({ icon, color }: { icon: IconName; color?: string }) {
  return (
    <View style={[ui.well, color ? { backgroundColor: alpha(color, 0.16) } : null]}>
      <Icon name={icon} size={17} color={color ?? C.soft} weight={1.9} />
    </View>
  );
}

type RowProps = {
  icon?: IconName;
  tint?: string;
  lead?: ReactNode;
  title: string;
  text?: string;
  value?: string;
  right?: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  /** `pick` marks a row that opens a chooser. */
  go?: "push" | "pick" | "none";
  color?: string;
  warn?: boolean;
  lines?: number;
  hint?: string;
};

export function Row({ icon, tint, lead, title, text, value, right, onPress, disabled, go = "push", color, warn, lines, hint }: RowProps) {
  const body = (
    <>
      {lead ?? (icon ? <Well icon={icon} color={tint} /> : null)}
      <View style={{ flex: 1, gap: 1 }}>
        <T style={[st.title, color ? { color } : null]} numberOfLines={2}>{title}</T>
        {text ? <T style={[st.small, warn && { color: C.warn }]} numberOfLines={lines}>{text}</T> : null}
      </View>
      {value ? <T style={st.value} numberOfLines={1}>{value}</T> : null}
      {right}
      {onPress && go !== "none" ? <Icon name={go === "pick" ? "updown" : "right"} size={14} color={C.faint} weight={2.3} /> : null}
    </>
  );
  const label = [title, value, text].filter(Boolean).join(", ");
  if (!onPress) return <View style={st.row} accessible={!right} accessibilityLabel={right ? undefined : label}>{body}</View>;
  return (
    <RowPress onPress={() => { haptic.tap(); onPress(); }} disabled={disabled} label={label} hint={hint} style={[st.row, disabled && { opacity: 0.45 }]}>
      {body}
    </RowPress>
  );
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <Switch
      accessibilityLabel={label}
      value={on}
      disabled={disabled}
      onValueChange={(v) => {
        // iOS switches tick by themselves.
        if (Platform.OS !== "ios") haptic.tap();
        onChange(v);
      }}
      trackColor={{ true: C.accent, false: C.node }}
      ios_backgroundColor={C.node}
      style={{ alignSelf: "center" }}
    />
  );
}

export function ToggleRow({ icon, tint, title, text, on, onChange, disabled }: { icon?: IconName; tint?: string; title: string; text?: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <View style={[st.row, disabled && { opacity: 0.5 }]}>
      {icon ? <Well icon={icon} color={tint} /> : null}
      {/* The switch speaks for the row; tapping the words flips it too. */}
      <Pressable style={{ flex: 1, gap: 1 }} accessible={false} disabled={disabled} onPress={() => { haptic.tap(); onChange(!on); }}>
        <T style={st.title}>{title}</T>
        {text ? <T style={st.small}>{text}</T> : null}
      </Pressable>
      <Toggle on={on} onChange={onChange} label={title} disabled={disabled} />
    </View>
  );
}

/** A row whose control sits under its label. */
export function Stacked({ title, text, right, children }: { title: string; text?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <View style={[st.pad, { gap: 10 }]}>
      <View style={st.line}>
        <View style={{ flex: 1, gap: 1 }}>
          <T style={st.title}>{title}</T>
          {text ? <T style={st.small}>{text}</T> : null}
        </View>
        {right}
      </View>
      {children}
    </View>
  );
}

// ---------- inputs ----------

export function Labeled({ label, hint, children, count }: { label: string; hint?: string; children: ReactNode; count?: string }) {
  return (
    <View style={{ gap: 7 }}>
      <View style={{ paddingHorizontal: 2, gap: 1 }}>
        <View style={st.line}>
          <T style={[st.kicker, { flex: 1 }]}>{label}</T>
          {count ? <T style={[st.tiny, { fontVariant: ["tabular-nums"] }]}>{count}</T> : null}
        </View>
        {hint ? <T style={st.small}>{hint}</T> : null}
      </View>
      {children}
    </View>
  );
}

/** Shown once text nears its limit. */
export const nearLimit = (text: string, max: number) => (text.length > max * 0.8 ? `${text.length}/${max}` : undefined);

export function Area({ rows = 5, code, style, ...p }: TextInputProps & { rows?: number; code?: boolean }) {
  return (
    <Field
      multiline
      textAlignVertical="top"
      scrollEnabled={false}
      {...(code ? { autoCapitalize: "none", autoCorrect: false, spellCheck: false } : {})}
      {...p}
      style={[{ minHeight: rows * 21 + 22, lineHeight: 21, paddingTop: 11, paddingBottom: 11 }, code && { fontFamily: mono, fontSize: 13.5, lineHeight: 20 }, style]}
    />
  );
}

export function Search({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <View style={s.search}>
      <Icon name="search" size={15} color={C.muted} />
      <TextInput accessibilityLabel={label} placeholder="Search" placeholderTextColor={C.faint} keyboardAppearance="dark" selectionColor={C.accentSoft} value={value} onChangeText={onChange} autoCapitalize="none" autoCorrect={false} returnKeyType="search" maxFontSizeMultiplier={1.4} style={s.searchText} />
      {value ? <Press onPress={() => onChange("")} label="Clear search" slop={10}><Icon name="close" size={14} color={C.muted} /></Press> : null}
    </View>
  );
}

export function Locked({ text, code, lines }: { text: string; code?: boolean; lines?: number }) {
  return (
    <View style={s.locked}>
      {text ? <T selectable style={[st.body, { color: C.dim }, code && { fontFamily: mono, fontSize: 13 }]} numberOfLines={lines}>{text}</T> : null}
      <LockNote />
    </View>
  );
}

export const LockNote = ({ text = "Edit on desktop" }: { text?: string }) => (
  <View style={[st.line, { gap: 5 }]}>
    <Icon name="lock" size={12} color={C.muted} />
    <T style={st.tiny}>{text}</T>
  </View>
);

export function Problem({ text }: { text: string }) {
  return (
    <Fold open={!!text}>
      <View style={[st.line, { alignItems: "flex-start", gap: 7, paddingHorizontal: 2 }]} accessibilityRole="alert" accessibilityLiveRegion="polite">
        <View style={{ paddingTop: 2 }}><Icon name="alert" size={14} color={C.err} /></View>
        <T style={[st.small, { flex: 1, color: C.err }]}>{text}</T>
      </View>
    </Fold>
  );
}

export function Note({ icon = "info", tone, children }: { icon?: IconName; tone?: string; children: ReactNode }) {
  return (
    <View style={[s.note, tone ? { backgroundColor: alpha(tone, 0.1), borderColor: alpha(tone, 0.25) } : null]}>
      <View style={{ paddingTop: 2 }}><Icon name={icon} size={15} color={tone ?? C.muted} /></View>
      <View style={{ flex: 1, gap: 8 }}>{typeof children === "string" ? <T style={[st.small, { color: C.soft }]}>{children}</T> : children}</View>
    </View>
  );
}

export function Chips<K extends string | number | null>({ label, items, value, onChange, disabled, grid }: { /** Four to a row. */ grid?: boolean; label: string; items: { id: K; label: string }[]; value: K; onChange: (k: K) => void; disabled?: boolean }) {
  return (
    <View style={s.chips} accessibilityRole="radiogroup" accessibilityLabel={label}>
      {items.map((i) => {
        const chip = <Chip key={String(i.id)} label={i.label} a11y={`${label}: ${i.label}`} on={i.id === value} disabled={disabled} onPress={() => i.id !== value && onChange(i.id)} />;
        return grid ? <View key={String(i.id)} style={{ width: "23.5%" }}>{chip}</View> : chip;
      })}
    </View>
  );
}

export function Chip({ label, a11y, on, onPress, disabled, icon, style }: { label: string; a11y?: string; on: boolean; onPress: () => void; disabled?: boolean; icon?: IconName; style?: StyleProp<ViewStyle> }) {
  return (
    <Press role="radio" state={{ checked: on }} label={a11y ?? label} disabled={disabled} slop={3} onPress={() => { haptic.tap(); onPress(); }} style={[s.chip, on && s.chipOn, style]}>
      {icon ? <Icon name={icon} size={13} color={on ? C.canvas : C.dim} /> : null}
      <T style={[s.chipText, on && { color: C.canvas, fontWeight: "600" }]} numberOfLines={1}>{label}</T>
    </Press>
  );
}

export function IconAction({ icon, label, onPress, color = C.dim, disabled }: { icon: IconName; label: string; onPress: () => void; color?: string; disabled?: boolean }) {
  return (
    <Press onPress={onPress} label={label} disabled={disabled} slop={4} scale={0.88} style={s.iconAction}>
      <Icon name={icon} size={16} color={color} />
    </Press>
  );
}

/** Save and discard for text that isn't saved as you type. Shown at the foot of the page. */
export function SaveBar({ dirty, busy, error, invalid, onSave, onDiscard, label = "Save" }: { dirty: boolean; busy: boolean; error?: string; invalid?: string; onSave: () => void; onDiscard?: () => void; label?: string }) {
  const dock = useContext(DockContext);
  const on = dirty || busy;
  useLayoutEffect(() => {
    if (!dock || !on) return;
    dock(
      <Rise from={10} style={{ gap: 8 }}>
        {error ? <Problem text={error} /> : null}
        <View style={st.line}>
          <T style={[st.small, { flex: 1, paddingLeft: 2 }, invalid ? { color: C.warn } : null]} numberOfLines={2}>{invalid || (dirty ? "Unsaved changes" : "")}</T>
          {onDiscard ? <Pill label="Discard" disabled={busy} onPress={() => { haptic.tap(); Keyboard.dismiss(); onDiscard(); }} /> : null}
          <Pill label={label} tone="solid" busy={busy} disabled={!!invalid || !dirty} onPress={onSave} />
        </View>
      </Rise>,
    );
  });
  useLayoutEffect(() => (dock && on ? () => dock(null) : undefined), [dock, on]);
  return null;
}

// ---------- choosing ----------

export type Option<K extends string> = { id: K; label: string; note?: string; lead?: ReactNode; off?: boolean };
export type OptionGroup<K extends string> = { title?: string; note?: string; options: Option<K>[] };

export function OptionSheet<K extends string>({ open, title, note, groups, value, onPick, onClose }: { open: boolean; title: string; note?: string; groups: OptionGroup<K>[]; value: K | undefined; onPick: (k: K) => void; onClose: () => void }) {
  const many = groups.reduce((n, g) => n + g.options.length, 0) > 9;
  return (
    <Sheet open={open} onClose={onClose} title={title} note={note} scrolls tall={many} closable={many}>
      <SheetScroll style={{ paddingHorizontal: 8 }}>
        {groups.map((g, gi) => (
          <View key={g.title ?? gi}>
            {g.title ? <T accessibilityRole="header" style={[st.kicker, { paddingHorizontal: 14, paddingTop: gi ? 14 : 2, paddingBottom: 4 }]}>{g.title}</T> : null}
            {g.note ? <T style={[st.small, { paddingHorizontal: 14, paddingVertical: 6 }]}>{g.note}</T> : null}
            {g.options.map((o) => {
              const on = o.id === value;
              return (
                <RowPress key={o.id} role="radio" state={{ checked: on }} disabled={o.off} label={o.note ? `${o.label}, ${o.note}` : o.label} fill={on ? ink(0.07) : undefined} style={[s.option, o.off && { opacity: 0.4 }]} onPress={() => { haptic.tap(); onClose(); if (!on) onPick(o.id); }}>
                  {o.lead}
                  <View style={{ flex: 1 }}>
                    <T style={{ fontSize: 15.5, fontWeight: on ? "600" : "400" }} numberOfLines={1}>{o.label}</T>
                    {o.note ? <T style={st.small} numberOfLines={2}>{o.note}</T> : null}
                  </View>
                  <View style={{ width: 18 }}>{on ? <Icon name="check" size={17} color={C.accentSoft} weight={2.5} /> : null}</View>
                </RowPress>
              );
            })}
          </View>
        ))}
      </SheetScroll>
    </Sheet>
  );
}

export function Check({ on }: { on: boolean }) {
  return <View style={[s.check, on && { backgroundColor: C.accent, borderColor: C.accent }]}>{on ? <Icon name="check" size={13} color="#fff" weight={3} /> : null}</View>;
}

export function Skeleton({ label = "Loading settings", groups = [3, 2, 3] }: { label?: string; groups?: number[] }) {
  return (
    <Shimmer label={label} style={{ gap: 22 }}>
      {groups.map((n, g) => (
        <View key={g} style={{ gap: 10 }}>
          <Bone w={70} h={11} />
          <View style={ui.cluster}>
            {Array.from({ length: n }, (_, i) => (
              <View key={i} style={[st.row, i > 0 && ui.divider]}>
                <Bone w={34} h={34} r={10} />
                <View style={{ flex: 1, gap: 8 }}><Bone w={i % 2 ? "32%" : "42%"} h={12} /><Bone w={i % 2 ? "64%" : "54%"} h={9} /></View>
              </View>
            ))}
          </View>
        </View>
      ))}
    </Shimmer>
  );
}

export function Nothing({ icon, title, text, children }: { icon: IconName; title: string; text: string; children?: ReactNode }) {
  return (
    <Rise style={s.nothing}>
      <Icon name={icon} size={22} color={C.muted} weight={1.7} />
      <T style={[st.title, { marginTop: 6 }]}>{title}</T>
      <T style={[st.small, { textAlign: "center", maxWidth: 280 }]}>{text}</T>
      {children ? <View style={{ marginTop: 10 }}>{children}</View> : null}
    </Rise>
  );
}

export function TextButton({ label, onPress, color = C.accentSoft, disabled }: { label: string; onPress: () => void; color?: string; disabled?: boolean }) {
  return (
    <Pressable onPress={() => { haptic.tap(); onPress(); }} disabled={disabled} hitSlop={10} accessibilityRole="button" style={({ pressed }) => ({ opacity: disabled ? 0.4 : pressed ? 0.55 : 1, alignSelf: "flex-start" })}>
      <T style={{ fontSize: 13.5, lineHeight: 18, fontWeight: "600", color }}>{label}</T>
    </Pressable>
  );
}

export const st = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 12, paddingVertical: 11, minHeight: 54 },
  pad: { paddingHorizontal: 12, paddingVertical: 12 },
  line: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
  body: { fontSize: 14.5, lineHeight: 21 },
  small: { fontSize: 13, lineHeight: 18, color: C.muted },
  tiny: { fontSize: 12, lineHeight: 16, color: C.muted },
  kicker: { fontSize: 13, lineHeight: 18, color: C.dim, fontWeight: "600" },
  value: { fontSize: 14.5, lineHeight: 20, color: C.dim, flexShrink: 1, maxWidth: "55%", textAlign: "right" },
});

const s = StyleSheet.create({
  foot: { paddingHorizontal: GUTTER, paddingTop: 8 },
  groupHead: { flexDirection: "row", alignItems: "flex-end", gap: 12, paddingHorizontal: 4 },
  search: { flexDirection: "row", alignItems: "center", gap: 8, height: 40, paddingHorizontal: 12, borderRadius: 12, backgroundColor: ink(0.06) },
  searchText: { flex: 1, color: C.ink, fontSize: 15, paddingVertical: 0, height: 40 },
  locked: { gap: 8, padding: 12, borderRadius: 12, backgroundColor: ink(0.04), borderWidth: 1, borderColor: C.hair },
  note: { flexDirection: "row", gap: 9, padding: 12, borderRadius: 14, borderCurve: "continuous", backgroundColor: C.fill, borderWidth: 1, borderColor: C.hair },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, minWidth: 38, height: 34, paddingHorizontal: 12, borderRadius: 17, backgroundColor: ink(0.07) },
  chipOn: { backgroundColor: C.ink },
  chipText: { fontSize: 13.5, lineHeight: 18, color: C.soft, fontWeight: "500", fontVariant: ["tabular-nums"] },
  iconAction: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
  option: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 14 },
  check: { width: 21, height: 21, borderRadius: 7, borderWidth: 1.5, borderColor: ink(0.28), alignItems: "center", justifyContent: "center" },
  nothing: { alignItems: "center", gap: 4, paddingVertical: 36, paddingHorizontal: 24, borderRadius: 18, borderCurve: "continuous", backgroundColor: ink(0.03) },
});
