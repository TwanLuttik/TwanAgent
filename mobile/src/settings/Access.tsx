import { useEffect, useState } from "react";
import { Keyboard, View } from "react-native";
import { ui } from "../connect/parts";
import { useSave } from "../hooks/useSettings";
import { addTools, commandLines, commandsProblem, isLocked, LIMITS, loosenedCommands, loosens, RULE_CHOICES, RULE_GROUPS, ruleLabel, toolChoices } from "../lib/settings";
import { haptic } from "../platform/native";
import type { RuleKey, Rules, RuleValue } from "../protocol/types";
import { Pill, RowPress, T } from "../ui/controls";
import { Fold, LinesSkeleton } from "../ui/Motion";
import { C } from "../ui/theme";
import { Segments } from "../usage/parts";
import { useEdit, useEdited } from "./context";
import { Area, Check, confirm, Group, Labeled, Locked, Note, Problem, SaveBar, Search, st, Stacked, TextButton, useLeaveGuard } from "./parts";

const MODES: { id: "all" | "some"; label: string }[] = [{ id: "all", label: "All" }, { id: "some", label: "Choose" }];

function Choices({ title, text, empty, options, value, onChange }: { title: string; text: string; empty: string; options: string[] | null; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const { online } = useEdit();
  const [query, setQuery] = useState("");
  const { all, shown } = toolChoices(options, value, query);
  const picked = (value ?? []).length;
  const full = picked >= LIMITS.tools;
  const many = (options?.length ?? 0) > LIMITS.tools;
  const mode = (m: "all" | "some") => {
    if (m === "all") onChange(null);
    // Choosing before the list arrives would save an empty selection.
    else if (value === null && options && !many) onChange(options);
  };
  return (
    <Group bare title={title} text={value === null ? (many ? `${text} There are more than ${LIMITS.tools}, too many to choose from here.` : text) : `${picked} of ${all.length} selected.${all.length > LIMITS.tools ? ` You can choose up to ${LIMITS.tools}.` : ""}`} right={
      <View pointerEvents={online ? "auto" : "none"} style={{ opacity: online ? 1 : 0.5 }}>
        <Segments small label={title} items={MODES} value={value === null ? "all" : "some"} off={options && !(many && value === null) ? undefined : "some"} onChange={mode} style={{ width: 136 }} />
      </View>
    }>
      <Fold open={value !== null} gap={8}>
        {value === null ? null : (
          <View style={ui.cluster}>
            {options === null && !all.length ? <View style={st.pad}><LinesSkeleton lines={3} /></View> : !all.length ? <T style={[st.small, st.pad]}>{empty}</T> : (
              <>
                <View style={[st.pad, { gap: 10 }]}>
                  <Search label={`Search ${title.toLowerCase()}`} value={query} onChange={setQuery} />
                  <View style={[st.line, { gap: 18, paddingHorizontal: 2 }]}>
                    <TextButton label="Select all" disabled={!online || !shown.length || full} onPress={() => onChange(addTools(value, shown))} />
                    <TextButton label="Clear" color={C.dim} disabled={!online || !shown.length} onPress={() => onChange(value.filter((n) => !shown.includes(n)))} />
                  </View>
                </View>
                {shown.map((name) => {
                  const on = value.includes(name);
                  const gone = !!options && !options.includes(name);
                  return (
                    <View key={name} style={ui.divider}>
                      <RowPress role="checkbox" state={{ checked: on }} label={name} disabled={!online || (full && !on)} style={[st.row, { minHeight: 46, paddingVertical: 8 }]} onPress={() => { haptic.tap(); onChange(on ? value.filter((n) => n !== name) : [...value, name]); }}>
                        <Check on={on} />
                        <T style={[st.body, { flex: 1, color: on ? C.ink : C.dim }]} numberOfLines={1}>{name}</T>
                        {gone ? <T style={st.tiny}>Unavailable</T> : null}
                      </RowPress>
                    </View>
                  );
                })}
                {shown.length ? null : <T style={[st.small, st.pad, ui.divider]}>Nothing matches that search.</T>}
              </>
            )}
          </View>
        )}
      </Fold>
    </Group>
  );
}

export function ToolsPage() {
  const { config, act, tools, toolsError, online } = useEdit();
  useEffect(() => {
    if (online) act.loadTools();
  }, [online, act]);
  return (
    <>
      {toolsError && !tools ? (
        <Note icon="alert" tone={C.err}>
          <T style={[st.small, { color: C.soft }]}>Couldn't load this project's tools. {toolsError}</T>
          <View style={{ alignSelf: "flex-start" }}><Pill label="Try again" icon="refresh" onPress={act.loadTools} /></View>
        </Note>
      ) : null}
      <Choices title="Skills" text="Every skill this project has enabled." empty="This project has no skills enabled." options={tools?.skills ?? null} value={config.skills} onChange={(skills) => act.change({ skills })} />
      <Choices title="Connectors" text="Every MCP server this project has enabled." empty="This project has no MCP servers enabled." options={tools?.connectors ?? null} value={config.connectors} onChange={(connectors) => act.change({ connectors })} />
    </>
  );
}

const sample = (list: string[]) => list.slice(0, 4).map((c) => `• ${c}`).join("\n") + (list.length > 4 ? `\n• and ${list.length - 4} more` : "");

function loosening(name: string, who: string, from: RuleValue, to: RuleValue) {
  const label = /^[A-Z]{2}/.test(name) ? name : name.toLowerCase();
  if (to === "allow") return { title: `Allow ${label}?`, text: `${who} and its team will be able to do this without asking you, including in background work.`, yes: "Allow" };
  return { title: `Change ${label} to ${ruleLabel(to)}?`, text: `This is now set to ${ruleLabel(from)}. ${to === "ask" ? `${who} will be able to ask you instead of being blocked.` : "It will follow the chat's permissions, which may let it happen without asking."}`, yes: "Change" };
}

export function ApprovalsPage() {
  const { config, captain, act, online } = useEdit();
  const rules = config.rules;
  const who = captain.name || "This captain";
  const allow = useEdited(rules.allow_commands.join("\n"));
  const ask = useEdited(rules.ask_commands.join("\n"));
  const save = useSave();
  const next: Partial<Rules> = {};
  const a = commandLines(allow.value);
  const b = commandLines(ask.value);
  if (!isLocked(config, "rules.allow_commands") && a.join("\n") !== rules.allow_commands.join("\n")) next.allow_commands = a;
  if (!isLocked(config, "rules.ask_commands") && b.join("\n") !== rules.ask_commands.join("\n")) next.ask_commands = b;
  const dirty = Object.keys(next).length > 0;
  useLeaveGuard(dirty);
  const problem = (next.allow_commands && commandsProblem(a)) || (next.ask_commands && commandsProblem(b)) || "";

  const set = async (key: RuleKey, label: string, to: RuleValue) => {
    const from = rules[key];
    if (loosens(from, to) && !(await confirm({ ...loosening(label, who, from, to), danger: true }))) return;
    act.change({ rules: { [key]: to } });
  };
  const discard = () => {
    allow.reset();
    ask.reset();
    save.clear();
  };
  const commit = async () => {
    Keyboard.dismiss();
    const { allowed, unasked } = loosenedCommands(rules, next);
    if (allowed.length || unasked.length) {
      const text = [allowed.length ? `${who} will run these without asking:\n${sample(allowed)}` : "", unasked.length ? `${who} will no longer always ask before:\n${sample(unasked)}` : ""].filter(Boolean).join("\n\n");
      if (!(await confirm({ title: "Loosen approvals?", text, yes: allowed.length ? "Allow" : "Save", danger: true }))) return;
    }
    if (await save.run(() => act.save({ rules: next }))) discard();
  };

  const list = (key: "allow_commands" | "ask_commands", label: string, hint: string, placeholder: string, field: typeof allow) => (
    <Labeled label={label} hint={hint}>
      {isLocked(config, `rules.${key}`) ? <Locked code text={rules[key].join("\n")} /> : (
        <Area code rows={3} accessibilityLabel={label} value={field.value} placeholder={placeholder} maxLength={LIMITS.commands * (LIMITS.command + 1)} editable={!save.busy} onChangeText={(v) => { field.set(v); save.clear(); }} />
      )}
    </Labeled>
  );

  return (
    <>
      {RULE_GROUPS.map((g) => (
        <Group key={g.title} title={g.title}>
          {g.rules.map((r) => (
            <Stacked key={r.key} title={r.label} text={r.text}>
              <View pointerEvents={online ? "auto" : "none"} style={{ opacity: online ? 1 : 0.5 }}>
                <Segments<RuleValue> label={r.label} items={RULE_CHOICES} value={rules[r.key]} onChange={(v) => void set(r.key, r.label, v)} />
              </View>
            </Stacked>
          ))}
        </Group>
      ))}
      <Group bare title="Command exceptions" text="One command per line.">
        <View style={{ gap: 14 }}>
          {list("allow_commands", "Always allow", "Commands that start with this. Never chained or redirected ones.", "cargo test", allow)}
          {list("ask_commands", "Always ask", "Commands that contain this.", "git push", ask)}
          {problem ? <Problem text={problem} /> : null}
          <SaveBar dirty={dirty} busy={save.busy} error={save.error} invalid={problem ? "Fix the list first" : online ? "" : "Offline"} onSave={commit} onDiscard={discard} />
        </View>
      </Group>
    </>
  );
}
