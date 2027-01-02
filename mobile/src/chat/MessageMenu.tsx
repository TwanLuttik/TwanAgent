import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, ScrollView, Share, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { useCopy } from "../hooks/useCopy";
import { addToDraft } from "../hooks/useDraft";
import { clock, dayLabel } from "../lib/format";
import { readable } from "../lib/plain-text";
import { haptic } from "../platform/native";
import { T } from "../ui/controls";
import { HoldContext } from "../ui/Markdown";
import { Sheet, SheetAction } from "../ui/Sheet";
import { C, GUTTER } from "../ui/theme";

type Held = { text: string; who: string; at: number; mine?: boolean };
type Menu = { open: boolean; select: boolean; held: Held | null };

const Open = createContext<((h: Held) => void) | null>(null);

/** Holds the actions for a long-pressed message. `draft` names the composer that can take text. */
export function MessageMenu({ children, draft }: { children: ReactNode; draft?: string }) {
  const [menu, setMenu] = useState<Menu>({ open: false, select: false, held: null });
  const copy = useCopy();
  const open = useCallback((held: Held) => {
    haptic.medium();
    Keyboard.dismiss();
    setMenu({ open: true, select: false, held });
  }, []);
  const close = useCallback(() => setMenu((m) => ({ ...m, open: false })), []);
  const held = menu.held;
  const text = useMemo(() => (held ? readable(held.text) : ""), [held]);
  const when = held?.at ? `${dayLabel(held.at)} at ${clock(held.at)}` : "";
  const then = (fn: () => void) => () => {
    close();
    fn();
  };
  const share = () => {
    close();
    // iOS can't present the share sheet while this one is still leaving.
    setTimeout(() => void Share.share({ message: text }).catch(() => {}), 320);
  };

  return (
    <Open.Provider value={open}>
      {children}
      <Sheet open={menu.open} onClose={close} title={menu.select ? "Select text" : held?.who || "Message"} note={when} scrolls={menu.select} tall={menu.select}>
        {menu.select ? (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: GUTTER + 4, paddingBottom: 16 }}>
            {Platform.OS === "ios" ? (
              // A read-only input is the one place iOS offers selection handles.
              <TextInput value={text} multiline editable={false} scrollEnabled={false} style={{ color: C.ink, fontSize: 16, lineHeight: 23, padding: 0 }} />
            ) : (
              <T selectable style={{ fontSize: 16, lineHeight: 23 }}>{text}</T>
            )}
          </ScrollView>
        ) : (
          <View>
            <SheetAction icon="copy" label="Copy" onPress={then(() => copy(text))} />
            <SheetAction icon="select" label="Select text" onPress={() => setMenu((m) => ({ ...m, select: true }))} />
            {draft && held ? <SheetAction icon="pencil" label={held.mine ? "Edit as new message" : "Use in a message"} onPress={then(() => addToDraft(draft, held.text.trim()))} /> : null}
            <SheetAction icon="share" label="Share" onPress={share} />
          </View>
        )}
      </Sheet>
    </Open.Provider>
  );
}

/** Wraps message text so a long press offers its actions. */
export function Holdable({ text, who, at, mine, style, children }: Held & { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const open = useContext(Open);
  const show = useCallback(() => open?.({ text, who, at, mine }), [open, text, who, at, mine]);
  if (!open || !text.trim()) return <View style={style}>{children}</View>;
  return (
    <Pressable
      onLongPress={show}
      delayLongPress={350}
      accessible={false}
      accessibilityActions={[{ name: "longpress", label: "Message actions" }]}
      onAccessibilityAction={show}
      style={style}
    >
      <HoldContext.Provider value={show}>{children}</HoldContext.Provider>
    </Pressable>
  );
}
