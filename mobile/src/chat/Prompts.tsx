import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useAction } from "../hooks/useAction";
import { useClient } from "../hooks/useClient";
import { ago } from "../lib/format";
import { haptic } from "../platform/native";
import { REVIEW_ON_DESKTOP } from "../protocol/approval";
import type { Approval, Choice } from "../protocol/types";
import { Card, Field, Glyph, Pill, Rise, T } from "../ui/controls";
import { Icon } from "../ui/Icon";
import { Markdown } from "../ui/Markdown";
import { alpha, C, ink, mono } from "../ui/theme";

export function ApprovalCard({ a, inline }: { a: Approval; inline?: boolean }) {
  const client = useClient();
  const { busy, run } = useAction();
  const answer = (allow: boolean) =>
    run(allow ? "y" : "n", async () => {
      haptic.light();
      await client.approve(a.id, allow);
      if (allow) haptic.success();
    });
  return (
    <Rise once={`ask:${a.id}`}>
      <Card tone={inline ? undefined : C.warn} style={inline ? { gap: 9, padding: 0, backgroundColor: "transparent", borderWidth: 0 } : { gap: 9 }}>
        {inline ? <T style={{ fontSize: 13.5, lineHeight: 19, fontWeight: "600" }}>{a.title}</T> : (
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ paddingTop: 2 }}><Glyph state="waiting" /></View>
          <View style={{ flex: 1 }}>
            <T style={{ fontSize: 12.5, lineHeight: 17, color: C.warn, fontWeight: "600" }}>{a.who ? `${a.who} needs approval` : "Needs your approval"}{a.at ? <T style={{ fontSize: 12, color: C.muted, fontWeight: "400" }}>{`  ${ago(a.at)}`}</T> : null}</T>
            <T style={{ fontWeight: "600" }}>{a.title}</T>
          </View>
        </View>
        )}
        {a.desktop_only ? (
          <>
            {a.detail ? (
              <ScrollView style={[s.well, { maxHeight: 130 }]} nestedScrollEnabled contentContainerStyle={s.pad}>
                <T selectable style={s.code}>{a.detail}</T>
              </ScrollView>
            ) : null}
            <T style={{ fontSize: 13.5, lineHeight: 19, color: C.soft }}>{REVIEW_ON_DESKTOP}</T>
          </>
        ) : (
          // Shown whole, with no inner scrolling or clipping, so Approve sits below all of it.
          <View style={[s.well, s.pad]}>
            <T selectable style={s.code}>{a.detail}</T>
          </View>
        )}
        <View style={s.actions}>
          <Pill label="Deny" busy={busy === "n"} disabled={!!busy} onPress={() => answer(false)} />
          {a.desktop_only ? null : <Pill label="Approve" icon="check" tone="solid" busy={busy === "y"} disabled={!!busy} onPress={() => answer(true)} />}
        </View>
      </Card>
    </Rise>
  );
}

export function ChoiceCard({ c }: { c: Choice }) {
  const client = useClient();
  const { busy, run } = useAction();
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [typing, setTyping] = useState(c.options.length === 0);
  const free = text.trim();
  const answers = c.multiple ? [...picked, ...(free ? [free] : [])] : free ? [free] : picked;
  const submit = (list: string[], key: string) =>
    list.length &&
    run(key, async () => {
      haptic.light();
      await client.choose(c.id, list);
      haptic.success();
    });
  const isRec = (l: string) => !!c.recommended && c.recommended.trim().toLowerCase() === l.trim().toLowerCase();
  return (
    <Rise once={`choice:${c.id}`}>
      <Card tone={C.accent} style={{ gap: 8 }}>
        <Markdown text={c.question} />
        {c.multiple ? <T style={s.hint}>Choose any that apply</T> : null}
        {c.options.map((o) => {
          const on = picked.includes(o.label) || busy === o.label;
          return (
            <Pressable
              key={o.label}
              disabled={!!busy}
              accessibilityRole={c.multiple ? "checkbox" : "button"}
              accessibilityState={c.multiple ? { checked: on, disabled: !!busy } : { disabled: !!busy }}
              onPress={() => {
                if (!c.multiple) return void submit([o.label], o.label);
                haptic.tap();
                setPicked((p) => (on ? p.filter((x) => x !== o.label) : [...p, o.label]));
              }}
              style={({ pressed }) => [s.option, (on || pressed) && { backgroundColor: alpha(C.accent, 0.28), borderColor: alpha(C.accent, 0.7) }]}
            >
              {c.multiple ? <View style={[s.box, on && { backgroundColor: C.accent, borderColor: C.accent }]}>{on ? <Icon name="check" size={12} color="#fff" weight={3} /> : null}</View> : null}
              <View style={{ flex: 1 }}>
                <T style={{ fontSize: 14.5, lineHeight: 20, fontWeight: "500" }}>{o.label}</T>
                {o.detail ? <T style={s.hint}>{o.detail}</T> : null}
              </View>
              {isRec(o.label) ? <T style={s.rec}>Suggested</T> : null}
            </Pressable>
          );
        })}
        {typing ? <Field value={text} onChangeText={setText} placeholder={c.options.length ? "Your own answer" : "Your answer"} multiline autoFocus={c.options.length > 0} style={{ maxHeight: 120 }} /> : null}
        <View style={[s.actions, { alignItems: "center" }]}>
          {!typing ? (
            <Pressable onPress={() => setTyping(true)} hitSlop={8} accessibilityRole="button" style={{ marginRight: "auto", minHeight: 32, justifyContent: "center" }}>
              <T style={[s.hint, { color: C.accentSoft, fontWeight: "500" }]}>Something else…</T>
            </Pressable>
          ) : null}
          {c.multiple || typing ? <Pill tone="solid" label="Send" disabled={!answers.length} busy={busy === "send"} onPress={() => submit(answers, "send")} /> : null}
        </View>
      </Card>
    </Rise>
  );
}

const s = StyleSheet.create({
  well: { backgroundColor: C.well, borderRadius: 9 },
  pad: { padding: 9 },
  code: { fontFamily: mono, fontSize: 12.5, lineHeight: 18, color: C.soft, writingDirection: "ltr", textAlign: "left" },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 10 },
  hint: { fontSize: 12.5, lineHeight: 17, color: C.dim },
  option: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 11, paddingVertical: 9, borderRadius: 11, backgroundColor: ink(0.06), borderWidth: 1, borderColor: C.hair },
  box: { width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, borderColor: C.faint, alignItems: "center", justifyContent: "center" },
  rec: { fontSize: 11, lineHeight: 15, fontWeight: "600", color: C.accentSoft, backgroundColor: alpha(C.accent, 0.2), paddingHorizontal: 7, paddingVertical: 2, borderRadius: 99, overflow: "hidden" },
});
