import { useEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";
import { settingsError, unsure } from "../client/settings";
import type { CaptainRef } from "../client/types";
import { ui } from "../connect/parts";
import { useLinger } from "../hooks/useAnimate";
import { useClient, useClientState } from "../hooks/useClient";
import { usePrefs } from "../hooks/usePrefs";
import { mayConfigure, reachable, useSetups, type HostSetup } from "../hooks/useSettings";
import { newCaptainSeed } from "../lib/avatar";
import { findModel } from "../lib/models";
import { CAPTAIN_TEMPLATES, CreateAttempt, LIMITS, newCaptain, offers } from "../lib/settings";
import type { CreateParams } from "../lib/stack";
import { tintOf } from "../lib/tint";
import { isEventTrigger, triggerLabel } from "../lib/triggers";
import { haptic } from "../platform/native";
import { RpcError } from "../protocol/connection";
import { LookPicker } from "../settings/Look";
import { Area, Chip, choiceControls, Intro, Labeled, nearLimit, Note, Page, Problem, Row, Skeleton, st, TextButton, ToggleRow, useLeaveGuard, usePicker, OptionSheet, type OptionGroup } from "../settings/parts";
import { Backdrop } from "../ui/Avatar";
import { Empty, Field, Pill, Rise } from "../ui/controls";
import type { IconName } from "../ui/Icon";
import { Fold } from "../ui/Motion";
import { ProviderMark } from "../ui/ProviderMark";
import { C } from "../ui/theme";

const ICONS: Record<string, IconName> = { lead: "flag", ci: "wrench", review: "branch", brief: "clock" };
type Spot = { hostId: string; id: string; name: string };
const keyOf = (hostId: string, id: string) => JSON.stringify([hostId, id]);

function ModelRow({ groups, model, onPick }: { groups: NonNullable<HostSetup["setup"]>["groups"]; model: string; onPick: (id: string) => void }) {
  const hit = findModel(groups, model);
  const open = usePicker("model", { controls: choiceControls(groups, model, onPick), choice: { title: "Model" } });
  return (
    <View style={ui.cluster}>
      <Row lead={hit ? <View style={ui.well}><ProviderMark provider={hit.group.id} size={17} /></View> : undefined} icon="sparkle" title={hit?.model.name ?? "Host default"} text={hit?.group.label} go="pick" onPress={open} hint="Chooses a model" />
    </View>
  );
}

function hostNote(h: HostSetup): string {
  if (!mayConfigure(h.host)) return "Update TwanAgent on this host to create captains here.";
  if (!reachable(h.host)) return h.host.phase === "connecting" ? "Connecting…" : "Offline";
  if (!h.setup) return h.loading ? "Loading projects…" : h.error || "Couldn't load projects.";
  return h.setup.projects.length ? "" : "No projects on this host.";
}

export function CreateScreen({ template: first, picking, onBack, onCreated, onLock }: CreateParams & { onBack: () => void; onCreated: (r: CaptainRef, warning?: string) => void; onLock?: (locked: boolean) => void }) {
  const client = useClient();
  const state = useClientState();
  const prefs = usePrefs();
  const { list, reload } = useSetups();
  const start = CAPTAIN_TEMPLATES.find((t) => t.id === first);
  const [templateId, setTemplateId] = useState(start?.id ?? "");
  const [name, setName] = useState(start?.name ?? "");
  const [job, setJob] = useState(start?.job ?? "");
  const [withRoutine, setWithRoutine] = useState(true);
  const [color, setColor] = useState(start ? "tide" : "blue");
  const [seed, setSeed] = useState(() => (start ? 42 : newCaptainSeed()));
  const [chosen, setChosen] = useState<Spot | null>(null);
  const [picked, setPicked] = useState("");
  const [choosing, setChoosing] = useState(picking === "project");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt] = useState(() => new CreateAttempt(() => client.settings.newId()));
  const alive = useRef(true);
  const lock = useRef(false);
  useEffect(() => () => void (alive.current = false), []);

  const template = CAPTAIN_TEMPLATES.find((t) => t.id === templateId);
  const routine = withRoutine ? (template?.routine ?? null) : null;
  const spots: Spot[] = list.flatMap((h) => (reachable(h.host) ? (h.setup?.projects ?? []) : []).map((p) => ({ hostId: h.host.host.id, id: p.id, name: p.name })));
  const loading = list.some((h) => h.loading && !h.setup);
  const many = list.length > 1;

  // Start in the project that was busy last.
  let spot: Spot | undefined;
  if (chosen) {
    const same = spots.filter((s) => s.hostId === chosen.hostId);
    // A restarted host hands out new ids.
    const named = same.filter((s) => s.name === chosen.name);
    spot = same.find((s) => s.id === chosen.id) ?? (named.length === 1 ? named[0] : undefined);
  } else if (!loading || list[0]?.setup) {
    const recent = [...state.captains].sort((a, b) => b.captain.updated_at - a.captain.updated_at)[0];
    spot = (recent && spots.find((s) => s.hostId === recent.hostId && s.name === recent.captain.project)) || spots[0];
  }
  const pinned = !chosen && spot ? keyOf(spot.hostId, spot.id) : "";
  useEffect(() => {
    if (pinned && spot) setChosen(spot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinned]);
  const home = spot && list.find((h) => h.host.host.id === spot.hostId);
  const groups = home?.setup?.groups ?? [];
  const fallback = home?.setup?.default_model ?? "";
  const model = [picked, prefs.model, fallback].find((m) => offers(groups, m)) ?? "";

  const dirty = !start && !!(name.trim() || job.trim());
  useLeaveGuard(dirty && !busy);

  const pick = (id: string) => {
    const next = CAPTAIN_TEMPLATES.find((t) => t.id === id);
    if (!name.trim() || name === template?.name) setName(next?.name ?? "");
    setJob(next?.job ?? "");
    setTemplateId(id);
    setWithRoutine(true);
  };

  const create = async () => {
    if (!spot || !name.trim() || lock.current) return;
    lock.current = true;
    Keyboard.dismiss();
    setBusy(true);
    setError("");
    const body = newCaptain({ name, projectId: spot.id, color, seed, job, model, routine });
    const hostId = spot.hostId;
    setChosen(spot);
    try {
      const made = await client.settings.create(hostId, { client_id: attempt.idFor(hostId, body), ...body });
      haptic.success();
      if (alive.current) onCreated({ hostId, captain: made.captain }, made.warning);
    } catch (e) {
      attempt.failed(unsure(e));
      haptic.error();
      lock.current = false;
      if (!alive.current) return;
      setBusy(false);
      setError(unsure(e) ? `${settingsError(e)} Trying again won't create a second captain.` : settingsError(e));
      if (e instanceof RpcError && (e.code === "not_found" || e.code === "invalid")) reload();
    }
  };

  const tint = tintOf(color);
  const frame = { title: "Create captain", backTo: "captains", onBack, onLock };
  const able = list.filter((h) => mayConfigure(h.host));
  const up = able.filter((h) => reachable(h.host));
  const waiting = able.some((h) => h.host.phase === "connecting");
  const slow = useLinger(waiting && !up.length, 6000);
  const retry = () => {
    void client.refresh().catch(() => {});
    reload();
  };
  const again = <Pill label="Try again" icon="refresh" onPress={retry} />;

  if (!spots.length && !dirty) {
    const failed = up.find((h) => h.error);
    const who = (up[0] ?? able[0] ?? list[0])?.host.host.name ?? "your computer";
    let body = null;
    if (!able.length && list.length) body = <Empty icon="desktop" title="Update TwanAgent" text={`This version of TwanAgent on ${who} can't create captains from your phone yet. Update it, or create the captain there.`} />;
    else if (loading || (waiting && !up.length && !slow)) return <Page {...frame}><Skeleton label="Loading projects" groups={[2, 3]} /></Page>;
    else if (!up.length) body = <Empty icon="offline" title={many ? "Can't reach your hosts" : `${who} is offline`} text="Captains are created on your computer or server. Check that it's awake and that Tailscale is on.">{again}</Empty>;
    else if (failed) body = <Empty icon="alert" title="Couldn't load projects" text={failed.error}>{again}</Empty>;
    else body = <Empty icon="folder" title="Add a project first" text={`Every captain works in one. Add a project in TwanAgent on ${up.length > 1 ? "one of your hosts" : who}, then come back here.`}>{again}</Empty>;
    return <Page {...frame} centered>{body}</Page>;
  }

  const options: OptionGroup<string>[] = many
    ? list.map((h) => ({ title: h.host.host.name, note: hostNote(h) || undefined, options: spots.filter((s) => s.hostId === h.host.host.id).map((s) => ({ id: keyOf(s.hostId, s.id), label: s.name })) }))
    : [{ options: spots.map((s) => ({ id: keyOf(s.hostId, s.id), label: s.name })) }];
  const lost = chosen && !spot ? list.find((h) => h.host.host.id === chosen.hostId) : undefined;

  return (
    <Page
      {...frame}
      picking={picking === "model" ? "model" : undefined}
      backdrop={<Backdrop a={tint.a} b={tint.b} seed={seed} fade={0.5} />}
      foot={
        <View style={{ gap: error ? 10 : 0 }}>
          <Problem text={error} />
          <Pill large tone="solid" label={busy ? "Creating…" : error ? "Try again" : "Create captain"} busy={busy} disabled={!name.trim() || !spot} onPress={create} />
        </View>
      }
    >
      <Intro>A teammate that remembers its job and can work on its own.</Intro>
      <View style={{ gap: 18 }}>
        <Labeled label="Start from">
          <View accessibilityRole="radiogroup" accessibilityLabel="Start from" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Chip label="Blank captain" icon="plus" on={!templateId} onPress={() => pick("")} />
            {CAPTAIN_TEMPLATES.map((t) => <Chip key={t.id} label={t.label} icon={ICONS[t.id]} on={t.id === templateId} onPress={() => pick(t.id)} />)}
          </View>
        </Labeled>
        <Labeled label="Name" count={nearLimit(name, LIMITS.name)}>
          <Field accessibilityLabel="Name" value={name} onChangeText={setName} placeholder="Ada" maxLength={LIMITS.name} returnKeyType="done" autoCorrect={false} editable={!busy} />
        </Labeled>
        <Labeled label="Project" hint="Where this captain and its team work.">
          <View style={ui.cluster}>
            <Row icon="folder" title={spot?.name ?? (loading ? "Loading projects…" : "Choose a project")} text={spot && many ? home?.host.host.name : undefined} go="pick" disabled={busy || !spots.length} onPress={() => { Keyboard.dismiss(); setChoosing(true); }} />
          </View>
          {lost ? (
            <Note icon="alert" tone={C.warn}>
              {reachable(lost.host) ? `${chosen!.name} isn't available on ${lost.host.host.name} anymore. Choose another project.` : `${lost.host.host.name} is offline. Wait for it or choose another project.`}
            </Note>
          ) : null}
          {!spots.length && !loading ? <View style={[st.line, { paddingHorizontal: 2 }]}><TextButton label="Load projects again" onPress={retry} /></View> : null}
        </Labeled>
        {groups.length ? (
          <Labeled label="Model" hint="Used for messages and routines.">
            <ModelRow groups={groups} model={model} onPick={setPicked} />
          </Labeled>
        ) : null}
        <Labeled label="Job" hint="Standing instructions this captain follows in every conversation." count={nearLimit(job, LIMITS.job)}>
          <Area accessibilityLabel="Job" rows={3} maxLength={LIMITS.job} value={job} onChangeText={setJob} placeholder="What is this captain responsible for?" editable={!busy} />
        </Labeled>
        <Fold open={!!template?.routine} gap={18}>
          {template?.routine ? (
            <View style={ui.cluster}>
              <ToggleRow icon={isEventTrigger(template.routine.trigger) ? "bolt" : "clock"} title={`Routine: ${template.routine.title}`} text={triggerLabel(template.routine.trigger)} on={withRoutine} onChange={setWithRoutine} />
            </View>
          ) : null}
        </Fold>
        <Rise>
          <Labeled label="Avatar">
            <LookPicker color={color} seed={seed} name={name} onColor={setColor} onSeed={setSeed} disabled={busy} />
          </Labeled>
        </Rise>
      </View>
      <OptionSheet
        open={choosing && spots.length > 0}
        title="Project"
        groups={options}
        value={spot ? keyOf(spot.hostId, spot.id) : undefined}
        onClose={() => setChoosing(false)}
        onPick={(k) => {
          setChosen(spots.find((s) => keyOf(s.hostId, s.id) === k) ?? null);
          setError("");
        }}
      />
    </Page>
  );
}
