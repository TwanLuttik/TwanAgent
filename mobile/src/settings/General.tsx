import { useState } from "react";
import { Keyboard, View } from "react-native";
import { ui } from "../connect/parts";
import { useSave } from "../hooks/useSettings";
import { effortLabel, findModel, orderedEfforts, summarize } from "../lib/models";
import { chooseRoleModel, colorId, DEFAULT_FOLLOWUPS, DEFAULT_MEMBERS, followupChoices, followupLabel, isLocked, LIMITS, membersValue, MOST_MEMBERS, ROLE_ROWS, roleSummary, WAKE_ROW } from "../lib/settings";
import type { RoleKey, RoleModel } from "../protocol/types";
import { Field, RowPress, RoleMark, T } from "../ui/controls";
import { Fold, Turn } from "../ui/Motion";
import { ProviderMark } from "../ui/ProviderMark";
import { C } from "../ui/theme";
import { Segments } from "../usage/parts";
import { useEdit, useEdited } from "./context";
import { LookPicker } from "./Look";
import { Area, Chips, choiceControls, Group, Labeled, Locked, nearLimit, Row, SaveBar, st, Stacked, TextButton, ToggleRow, useLeaveGuard, usePicker, Well } from "./parts";

export function ProfilePage() {
  const { config, captain, act, online, model, modelLoading, modelError, reloadModel, running } = useEdit();
  const name = useEdited(config.captain.name);
  const save = useSave();
  useLeaveGuard(name.dirty);
  const open = usePicker("model", model ? { controls: model, running } : null);
  const sum = model ? summarize(model.groups, model.now) : null;
  // The desktop keeps longer names than a phone may save.
  const invalid = !name.value.trim() ? "Give this captain a name" : [...name.value.trim()].length > LIMITS.name ? `Keep it to ${LIMITS.name} characters` : "";
  const commit = async () => {
    if (!name.dirty || invalid) return;
    Keyboard.dismiss();
    if (await save.run(() => act.save({ name: name.value }))) name.reset();
  };
  return (
    <>
      <SaveBar dirty={name.dirty} busy={save.busy} error={save.error} invalid={invalid || (online ? "" : "Offline")} onSave={commit} onDiscard={() => { name.reset(); save.clear(); }} />
      <Group title="Identity">
        <View style={[st.pad, { gap: 10 }]}>
          {isLocked(config, "name") ? (
            <>
              <T style={st.title}>Name</T>
              <Locked text={config.captain.name} />
            </>
          ) : (
            <Labeled label="Name" count={nearLimit(name.value, LIMITS.name)}>
              <Field accessibilityLabel="Name" value={name.value} onChangeText={(v) => { name.set(v); save.clear(); }} maxLength={Math.max(LIMITS.name, config.captain.name.length)} placeholder="Ada" returnKeyType="done" autoCorrect={false} onSubmitEditing={commit} editable={!save.busy} />
            </Labeled>
          )}
        </View>
        <Row title="Project" text="Where this captain and its team work. Move it on the desktop." value={captain.project || "No project"} />
      </Group>
      <Group title="Model" text="Used for your messages, routines, follow-ups, and its team unless you choose otherwise. The composer changes the same model.">
        {model && sum ? (
          <Row lead={<View style={ui.well}><ProviderMark provider={sum.provider} size={17} /></View>} title={sum.name} text={model.error || sum.problem || (sum.effort ? `${sum.effort} thinking` : "This captain")} warn={!!(model.error || sum.problem)} go="pick" disabled={!online} onPress={() => { model.clearError(); model.reload(); open(); }} />
        ) : modelError && online ? (
          <Row icon="sparkle" title="This captain" text={`${modelError} Tap to try again.`} warn go="none" onPress={reloadModel} />
        ) : (
          <Row icon="sparkle" title="This captain" text={modelLoading ? "Loading…" : online ? "This host can't change the model from your phone." : "Available once the host is back."} />
        )}
      </Group>
      <Group bare title="Appearance" text="The color also tints your messages to this captain.">
        <LookPicker chat color={colorId(config.captain)} fallback={config.captain.color} seed={config.captain.seed} name={name.value} disabled={!online} onColor={(color_id) => act.change({ color_id })} onSeed={(seed) => act.change({ seed })} />
      </Group>
    </>
  );
}

export function BehaviorPage() {
  const { config, act, online } = useEdit();
  const job = useEdited(config.job);
  const save = useSave();
  useLeaveGuard(job.dirty);
  const commit = async () => {
    Keyboard.dismiss();
    if (await save.run(() => act.save({ job: job.value }))) job.reset();
  };
  return (
    <>
      <Group bare title="Job" text="Standing instructions it follows in every conversation." right={nearLimit(job.value, LIMITS.job) ? <T style={st.tiny}>{nearLimit(job.value, LIMITS.job)}</T> : undefined}>
        {isLocked(config, "job") ? <Locked text={config.job} /> : (
          <View>
            <Area accessibilityLabel="Job" rows={6} maxLength={LIMITS.job} value={job.value} onChangeText={(v) => { job.set(v); save.clear(); }} placeholder="What is this captain responsible for?" editable={!save.busy} />
            <SaveBar dirty={job.dirty} busy={save.busy} error={save.error} invalid={online ? "" : "Offline"} onSave={commit} onDiscard={() => { job.reset(); save.clear(); }} />
          </View>
        )}
      </Group>
      <Group title="Work">
        <Stacked title="Automatic follow-ups" text={`How often it continues by itself after a member finishes. Auto allows ${DEFAULT_FOLLOWUPS}, plus one for each plan step it finishes.`}>
          <Chips grid label="Automatic follow-ups" disabled={!online} value={config.max_followups} items={followupChoices(config.max_followups).map((n) => ({ id: n, label: followupLabel(n) }))} onChange={(max_followups) => act.change({ max_followups })} />
        </Stacked>
      </Group>
      <Group title="Updates">
        <ToggleRow icon="bell" title="Notifications" text="Show a notice when this captain has news." on={!config.muted} disabled={!online} onChange={(on) => act.change({ muted: !on })} />
      </Group>
    </>
  );
}

function RoleRow({ role, title, text, open, onToggle }: { role: RoleKey; title: string; text: string; open: boolean; onToggle: () => void }) {
  const { config, act, online, groups, model, modelError, reloadModel } = useEdit();
  const value = config.role_models[role];
  const inherit = role === "small" ? "Same as role" : "Same as captain";
  const base = model?.now;
  const chosen = value?.model ?? "";
  const effort = value?.effort ?? "";
  const hit = findModel(groups, chosen);
  const using = findModel(groups, chosen || base?.model || "");
  const efforts = orderedEfforts(using?.model.efforts ?? []);
  const shown = effort && !efforts.some((e) => e.id === effort) ? [...efforts, { id: effort, label: effortLabel(effort) }] : efforts;
  const set = (next: RoleModel | null) => act.change({ role_models: { [role]: next } });
  const pick = usePicker(`role-${role}`, groups?.length ? { controls: choiceControls(groups, chosen, (id) => set(chooseRoleModel(groups, value, id, base?.effort))), choice: { title: `Model for ${title.toLowerCase()}`, none: { label: inherit } } } : null);
  const missing = !!chosen && !!groups && !hit?.group.available;
  const summary = roleSummary(groups, role, value);
  return (
    <View>
      <RowPress onPress={onToggle} label={`${title}, ${summary}`} state={{ expanded: open }} style={st.row}>
        {role === "small" ? <Well icon="bolt" /> : role === "wake" ? <Well icon="reply" /> : <View style={{ width: 34, alignItems: "center" }}><RoleMark role={role} size={30} /></View>}
        <View style={{ flex: 1, gap: 1 }}>
          <T style={st.title}>{title}</T>
          <View style={[st.line, { gap: 5 }]}>
            {hit ? <ProviderMark provider={hit.group.id} size={12} /> : null}
            <T style={[st.small, { flexShrink: 1 }, value ? { color: C.soft } : null, missing && { color: C.warn }]} numberOfLines={1}>{summary}</T>
          </View>
        </View>
        <Turn on={open} icon="down" to={180} color={C.faint} />
      </RowPress>
      <Fold open={open}>
        <View style={[st.pad, ui.divider, { gap: 12 }]}>
          <T style={st.small}>{text}</T>
          <View style={[ui.cluster, { borderRadius: 13 }]}>
            <Row lead={hit ? <ProviderMark provider={hit.group.id} size={16} /> : undefined} title="Model" value={chosen ? (hit?.model.name ?? chosen) : inherit} go="pick" disabled={!online || !groups?.length} onPress={pick} />
          </View>
          {missing ? <T style={[st.small, { color: C.warn }]}>This model isn't available, so the captain's model is used.</T> : null}
          {!groups?.length ? <T style={st.small}>{groups ? "No models are available on this host." : modelError || "Models aren't loaded yet."}</T> : null}
          {!groups && modelError && online ? <TextButton label="Try again" onPress={reloadModel} /> : null}
          {shown.length ? (
            <View style={{ gap: 7 }}>
              <T style={st.kicker}>Effort</T>
              <Chips label={`Effort for ${title.toLowerCase()}`} disabled={!online} value={effort} items={[...(chosen ? [] : [{ id: "", label: "Same effort" }]), ...shown]} onChange={(e) => set({ model: chosen, effort: e })} />
            </View>
          ) : using ? <T style={st.small}>This model has no effort levels.</T> : null}
        </View>
      </Fold>
    </View>
  );
}

const SIZES = Array.from({ length: MOST_MEMBERS }, (_, i) => ({ id: String(i + 1), label: String(i + 1) }));

export function TeamPage() {
  const { config, act, online, show } = useEdit();
  const [open, setOpen] = useState<string | null>(show ?? null);
  const members = config.max_members ?? DEFAULT_MEMBERS;
  const row = (r: { key: RoleKey; title: string; text: string }) => <RoleRow key={r.key} role={r.key} title={r.title} text={r.text} open={open === r.key} onToggle={() => setOpen(open === r.key ? null : r.key)} />;
  return (
    <>
      <Group title="Size">
        <Stacked title="Members at once" text="More members finish sooner but spend tokens faster. Extra members wait in line." right={<T style={st.small}>{members === DEFAULT_MEMBERS ? `${members} (default)` : `Default ${DEFAULT_MEMBERS}`}</T>}>
          <View pointerEvents={online ? "auto" : "none"} style={{ opacity: online ? 1 : 0.5 }}>
            <Segments label="Members at once" items={SIZES} value={String(members)} onChange={(n) => act.change({ max_members: membersValue(Number(n)) })} />
          </View>
        </Stacked>
      </Group>
      <Group title="Models by role" text="If a chosen model isn't available, the member uses the captain's model.">{ROLE_ROWS.map(row)}</Group>
      <Group title="Automatic follow-ups" text="By default these use the captain's model. A different model can't reuse the captain's prompt cache, so each switch rereads the whole conversation and can cost more than it saves.">{row(WAKE_ROW)}</Group>
    </>
  );
}
