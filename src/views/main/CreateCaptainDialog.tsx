import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ListSkeleton } from "../../components/Skeleton";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { Failure, MemoryPanel, RoutinesPanel, Toggle, useCaptainDetail } from "../../components/CaptainSettingsPanels";
import { MacrosPanel, useCaptainMacroCount } from "../../components/captain/MacroList";
import { Symbol } from "../../components/Symbol";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Field,
  IconButton,
  Input,
  OptionSelect,
  ScreenDialogBody,
  SideTabs,
  Textarea,
  useDialogPresence,
  type ScreenDialogMotion,
} from "../../components/ui";
import { newCaptainSeed, type CaptainAvatarType } from "../../lib/captain-avatar";
import { CAPTAIN_TEMPLATES, captainCan, commandLines, emptySettings, readSettings, settingsPatch, triggerLabel, type CaptainSettings } from "../../lib/captain-settings";
import { captainModelChoice, captainModelOf, captainModelOptions, captainModels, loadCaptainDefaultModel, pickCaptainModel, saveCaptainDefaultModel } from "../../lib/captain-model";
import { isSameProject } from "../../lib/all-projects";
import { rebaseLook, rebaseSettings } from "../../lib/captain-phone";
import { profileFromStored } from "../../lib/captain-profile";
import { moveBlocked } from "../../lib/captain-children";
import { loadModel } from "../../lib/prefs";
import { useServerProviders, useStoredCaptainModel } from "../../hooks/useCaptainModelChoice";
import { orderModels } from "../../components/composer/ModelSelect";
import { useCaptains } from "../../components/CaptainWatcher";
import { folderName } from "../../lib/core";
import { worktreeListsFor } from "../../lib/worktree";
import { captainSettingsTarget, createCaptainOpen, createCaptainProject, defaultCaptainProject, isCaptainProject, setCaptainDeleteTarget, setCreateCaptainOpen, subscribeCreateCaptain, type CaptainSettingsTarget } from "../../lib/create-captain";
import { FlatChromeProvider } from "../settings/SettingsChrome";
import { AvatarPicker, RulesPage, type CaptainLook, BehaviorPage, ModelGroup, ProfilePage, TeamPage, ToolsPage, type TeamModels, type RuleLists } from "./CaptainSettingsPages";
import { useMain } from "./context";

type Tab = "general" | "behavior" | "team" | "tools" | "rules" | "routines" | "macros" | "memory";
const TABS: { id: Tab; label: string; icon: string; group: string }[] = [
  { id: "general", label: "Profile", icon: "person", group: "Captain" },
  { id: "behavior", label: "Behavior", icon: "slider.horizontal.3", group: "Captain" },
  { id: "team", label: "Team", icon: "person.2", group: "Captain" },
  { id: "tools", label: "Tools", icon: "wrench", group: "Access" },
  { id: "rules", label: "Approvals", icon: "lock", group: "Access" },
  { id: "routines", label: "Routines", icon: "clock", group: "Work" },
  { id: "macros", label: "Macros", icon: "bolt", group: "Work" },
  { id: "memory", label: "Memory", icon: "brain", group: "Work" },
];
const NO_LISTS: RuleLists = { allow: "", ask: "" };

function listsOf(settings: CaptainSettings): RuleLists {
  return { allow: settings.rules.allow_commands.join("\n"), ask: settings.rules.ask_commands.join("\n") };
}

function close() {
  setCreateCaptainOpen(false);
}

/** Name, project, and avatar for a new captain, and everything about an existing one. */
export function CreateCaptainDialog() {
  const open = useSyncExternalStore(subscribeCreateCaptain, createCaptainOpen, () => false);
  const editing = useSyncExternalStore(subscribeCreateCaptain, captainSettingsTarget, () => null);
  // Keep showing the same captain while the dialog animates out.
  const [held, setHeld] = useState<CaptainSettingsTarget | null>(editing);
  if (open && held !== editing) setHeld(editing);
  const { mounted, motion } = useDialogPresence(open);
  if (!mounted) return null;
  const target = open ? editing : held;
  return target?.project ? <CaptainSettingsDialog key={target.id} editing={target} motion={motion} /> : <CaptainFormDialog key={target?.id ?? "new"} editing={target} motion={motion} />;
}

function useCaptainForm(editing: CaptainSettingsTarget | null) {
  const { allProjectGroups, createCaptain, updateCaptain, models: offered, workspace, conversations, activeId, model: chipModel, remoteWorkspace } = useMain();
  const projects = allProjectGroups.filter((row) => row.path && row.name && !row.missing && isCaptainProject(row.path));
  const [name, setName] = useState(editing?.name ?? "");
  const board = useCaptains();
  const pinned = editing?.project ? moveBlocked(board, editing.id) : "";
  const [chosen, setProject] = useState(() =>
    editing?.project ||
    defaultCaptainProject(allProjectGroups, editing ? "" : createCaptainProject(), workspace || "", worktreeListsFor(workspace || "")),
  );
  const project = pinned && editing ? editing.project : chosen;
  const [avatar, setAvatar] = useState<CaptainAvatarType>(editing?.avatar ?? "wave");
  const [color, setColor] = useState(editing?.color ?? "blue");
  const [seed, setSeed] = useState(() => (editing ? editing.seed : newCaptainSeed()));
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState<CaptainSettings>(emptySettings);
  const [base, setBase] = useState<CaptainSettings | null>(null);
  const [lists, setLists] = useState<RuleLists>(NO_LISTS);
  // The look this form started from. A phone may move it while the form is open.
  const [origin, setOrigin] = useState(() => ({ name: editing?.name ?? "", avatar: editing?.avatar ?? ("wave" as CaptainAvatarType), color: editing?.color ?? "blue", seed: editing?.seed ?? 0 }));

  const known = allProjectGroups.find((row) => row.path === project);
  const projectOptions = [
    ...projects.map((row) => ({ value: row.path, label: row.name })),
    ...(project && !known ? [{ value: project, label: folderName(project) }] : []),
  ];
  const edited: CaptainSettings = {
    ...settings,
    job: settings.job.trim(),
    rules: { ...settings.rules, allow_commands: commandLines(lists.allow), ask_commands: commandLines(lists.ask) },
  };
  const patch = base ? settingsPatch({ ...base, job: base.job.trim() }, edited) : {};

  const models = orderModels(offered ?? []);
  const here = Boolean(project) && isSameProject(project, workspace || "");
  const record = board.captains.find((row) => row.id === editing?.id);
  const remote = Boolean(known?.remote || known?.server || (here && remoteWorkspace) || (project === editing?.project && record?.remote));
  const usable = captainModels(models, useServerProviders(project, remote, here ? remoteWorkspace?.providers : null));
  const [sharedBase, setSharedBase] = useState(loadCaptainDefaultModel);
  const [shared, setShared] = useState(sharedBase);
  const [picked, setPicked] = useState("");
  const lastUsed = pickCaptainModel(models, loadModel(), chipModel);
  const home = editing?.project ?? "";
  const siblings: { id: string; model?: string | null }[] = !home
    ? []
    : isSameProject(home, workspace || "")
      ? conversations
      : (allProjectGroups.find((row) => isSameProject(row.path, home))?.conversations ?? []);
  const listed = siblings.find((row) => row.id === editing?.id)?.model?.trim() ?? "";
  const stored = useStoredCaptainModel(editing?.project ? editing.id : "", editing?.project ?? "", listed);
  const start = pickCaptainModel(usable, shared, loadModel(), chipModel);
  const current = !editing?.project ? start : stored === null ? "" : captainModelOf(record, stored) || (activeId === editing.id && chipModel) || start;
  // A pick made before switching to a server that can't run it gives way.
  const model = picked && (editing?.project || usable.some((row) => row.id === picked)) ? picked : current;
  const modelChanged = Boolean(editing?.project && picked && picked !== current);

  const seenLook = useRef(record?.phone?.look ?? 0);
  const lookNow = record?.phone?.look ?? 0;
  useEffect(() => {
    if (!record || busy || lookNow <= seenLook.current) return;
    seenLook.current = lookNow;
    const next = profileFromStored(record);
    if (!next) return;
    const stored = { name: next.name, avatar: next.avatar, color: next.color, seed: next.seed };
    const shown = rebaseLook(origin, { name, avatar, color, seed }, stored);
    setOrigin(stored);
    setName(shown.name);
    setAvatar(shown.avatar);
    setColor(shown.color);
    setSeed(shown.seed);
  }, [lookNow, busy]);

  const dirty = Boolean(
    editing &&
      (modelChanged ||
        shared !== sharedBase ||
        name.trim() !== origin.name.trim() ||
        project !== editing.project ||
        avatar !== origin.avatar ||
        color !== origin.color ||
        seed !== origin.seed ||
        Object.keys(patch).length > 0),
  );

  function load(next: CaptainSettings) {
    setBase(next);
    setSettings(next);
    setLists(listsOf(next));
  }
  /** Takes in settings a phone changed, keeping the user's own edits. */
  function follow(next: CaptainSettings) {
    if (!base || busy || !Object.keys(settingsPatch(base, next)).length) return;
    const merged = rebaseSettings(base, edited, next);
    const lines = listsOf(merged);
    setBase(next);
    setSettings(merged);
    setLists({
      allow: commandLines(lists.allow).join("\n") === lines.allow ? lists.allow : lines.allow,
      ask: commandLines(lists.ask).join("\n") === lines.ask ? lists.ask : lines.ask,
    });
  }
  function discard() {
    if (!editing) return;
    setName(origin.name);
    setProject(editing.project);
    setAvatar(origin.avatar);
    setColor(origin.color);
    setSeed(origin.seed);
    setPicked("");
    setShared(sharedBase);
    if (base) load(base);
  }

  async function save(routine: (typeof CAPTAIN_TEMPLATES)[number]["routine"] = null) {
    const title = name.trim();
    if (!title || !isCaptainProject(project) || busy) return;
    setBusy(true);
    try {
      const look = { name: title, project, avatar, color, seed };
      const saved = editing
        ? await updateCaptain({ id: editing.id, ...look, from: editing.project, base: origin, settings: base ? patch : undefined, model: modelChanged ? picked : undefined })
        : await createCaptain({ ...look, settings: settingsPatch(emptySettings(), edited), model, routine });
      if (!saved) return;
      if (shared !== sharedBase) {
        saveCaptainDefaultModel(shared);
        setSharedBase(shared);
      }
      close();
    } finally {
      setBusy(false);
    }
  }

  return {
    name, setName, project, setProject, color, seed,
    look: { avatar, color, seed },
    setLook: (look: CaptainLook) => {
      setAvatar(look.avatar);
      setColor(look.color);
      setSeed(look.seed);
    },
    settings,
    update: (next: Partial<CaptainSettings>) => setSettings((now) => ({ ...now, ...next })),
    loaded: Boolean(base),
    load, follow, discard, save,
    phoneEdit: record?.phone?.rev ?? 0, lists, setLists, dirty,
    ready: name.trim().length > 0 && isCaptainProject(project) && !busy,
    projectOptions,
    pinned,
    model,
    setModel: setPicked,
    modelOptions: captainModelOptions(usable, model),
    team: !remote || captainCan(record, "team_settings"),
    teamModels: {
      base: model,
      options: (keep) => captainModelOptions(usable, keep),
      efforts: (id) => (models.find((row) => row.id === id)?.efforts ?? []).map((row) => ({ value: row.id, label: row.label || row.id })),
      choose: (id, effort) => captainModelChoice(id, models, { effort: effort || record?.last_effort }),
      effort: captainModelChoice(model, models, { effort: record?.last_effort }).effort,
      savings: !remote || captainCan(record, "savings"),
    } satisfies TeamModels,
    shared,
    setShared,
    sharedOptions: captainModelOptions(models, shared),
    lastUsed: models.find((row) => row.id === lastUsed)?.name ?? lastUsed,
    projectName: known?.name ?? (project ? folderName(project) : ""),
  };
}


function CaptainSettingsDialog({ editing, motion }: { editing: CaptainSettingsTarget; motion: ScreenDialogMotion }) {
  const form = useCaptainForm(editing);
  const [tab, setTab] = useState<Tab>(editing.tab ?? "general");
  const { detail, error, reload } = useCaptainDetail(editing.id, editing.project, editing.name);
  // Take the stored settings once, so later refreshes don't undo edits.
  useEffect(() => {
    if (!detail) return;
    if (!form.loaded) form.load(readSettings(detail.captain.settings));
    else if (form.phoneEdit) form.follow(readSettings(detail.captain.settings));
  }, [detail, form.loaded]);
  const opened = useRef(form.phoneEdit);
  useEffect(() => {
    if (form.phoneEdit === opened.current) return;
    opened.current = form.phoneEdit;
    void reload();
  }, [form.phoneEdit]);

  const macros = useCaptainMacroCount(editing.id, editing.project);
  const counts: Partial<Record<Tab, number>> = { routines: detail?.routines.length, macros: macros || undefined, memory: detail?.memories.length };
  const instant = tab === "routines" || tab === "macros" || tab === "memory";
  const pending = error ? <Failure text={error} /> : <ListSkeleton label="Loading" className="py-1" />;

  return (
    <Dialog
      label="Captain settings"
      {...motion}
      onClose={close}
      width="wide"
      zClass="z-[60]"
      flush
      className="flex h-[min(680px,calc(100%-2rem))] max-w-[860px]"
    >
      <div className="flex w-48 shrink-0 flex-col bg-ink/[0.025]">
        <div className="flex shrink-0 items-center gap-2.5 px-5 pt-5 pb-3">
          <CaptainAvatar color={form.color} seed={form.seed} className="size-9 shrink-0 [image-rendering:pixelated]" />
          <div className="min-w-0">
            <p className="m-0 truncate text-[13px] font-semibold text-ink">{form.name.trim() || editing.name}</p>
            <p className="m-0 truncate text-[12px] text-muted">{form.projectName || "No project"}</p>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-3">
          <SideTabs
            label="Captain settings sections"
            value={tab}
            onChange={setTab}
            options={TABS.filter((row) => row.id !== "team" || form.team).map((row) => ({ ...row, badge: counts[row.id], icon: <Symbol name={row.icon} className="size-4 shrink-0" /> }))}
          />
        </div>
        <div className="flex shrink-0 p-3">
          <Button variant="toolbar" className="w-full justify-start! gap-2.5! text-muted! hover:text-err!" onClick={() => setCaptainDeleteTarget(editing)}>
            <Symbol name="trash" className="size-4" />
            Delete captain
          </Button>
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 pr-4 pl-[22px]">
          <DialogTitle>{TABS.find((row) => row.id === tab)?.label}</DialogTitle>
          {instant ? <span className="text-[12px] text-muted/80">Changes apply right away</span> : null}
          <IconButton tone="flat" label="Close captain settings" title="Close" className="ml-auto" onClick={close}>
            <Symbol name="xmark" className="size-3.5" />
          </IconButton>
        </header>
        <ScreenDialogBody key={tab}>
          <FlatChromeProvider>
            {tab === "general" ? (
              <ProfilePage
                name={form.name}
                onName={form.setName}
                onSubmit={() => form.dirty && void form.save()}
                project={form.project}
                movedFrom={form.project !== editing.project}
                pinned={form.pinned}
                projects={form.projectOptions}
                onProject={form.setProject}
                look={form.look}
                onLook={form.setLook}
                model={
                  <ModelGroup
                    model={form.model}
                    options={form.modelOptions}
                    onModel={form.setModel}
                    shared={form.shared}
                    sharedOptions={form.sharedOptions}
                    lastUsed={form.lastUsed}
                    onShared={form.setShared}
                  />
                }
              />
            ) : !detail || !form.loaded ? (
              pending
            ) : tab === "behavior" ? (
              <BehaviorPage settings={form.settings} onChange={form.update} />
            ) : tab === "team" ? (
              <TeamPage settings={form.settings} models={form.teamModels} onChange={form.update} />
            ) : tab === "tools" ? (
              <ToolsPage home={editing.project} settings={form.settings} onChange={form.update} />
            ) : tab === "rules" ? (
              <RulesPage rules={form.settings.rules} lists={form.lists} onChange={(rules) => form.update({ rules })} onLists={form.setLists} />
            ) : tab === "routines" ? (
              <RoutinesPanel id={editing.id} routines={detail.routines} remote={detail.captain.remote} />
            ) : tab === "macros" ? (
              <MacrosPanel id={editing.id} home={editing.project} />
            ) : (
              <MemoryPanel id={editing.id} memories={detail.memories} />
            )}
          </FlatChromeProvider>
        </ScreenDialogBody>
        {form.dirty || !instant ? (
          <footer className="flex h-14 shrink-0 items-center justify-end gap-2 border-t border-ink/[0.07] pr-4 pl-[22px]">
            <span className={`mr-auto text-[12px] ${form.name.trim() ? "text-muted" : "text-err"}`} aria-live="polite">
              {!form.name.trim() ? "Give this captain a name" : form.dirty ? "Unsaved changes" : "No changes"}
            </span>
            {form.dirty ? (
              <Button variant="ghost" onClick={form.discard}>
                Discard
              </Button>
            ) : null}
            <Button variant="primary" disabled={!form.ready || !form.dirty} onClick={() => void form.save()}>
              Save
            </Button>
          </footer>
        ) : null}
      </div>
    </Dialog>
  );
}

/** A new captain, or one without a project. */
function CaptainFormDialog({ editing, motion }: { editing: CaptainSettingsTarget | null; motion: ScreenDialogMotion }) {
  const form = useCaptainForm(editing);
  const [templateId, setTemplateId] = useState("");
  const [withRoutine, setWithRoutine] = useState(true);
  const template = CAPTAIN_TEMPLATES.find((row) => row.id === templateId);
  const routine = withRoutine ? (template?.routine ?? null) : null;
  const heading = editing ? "Choose a project" : "Create captain";

  function pickTemplate(id: string) {
    const next = CAPTAIN_TEMPLATES.find((row) => row.id === id);
    if (!form.name.trim() || form.name === template?.name) form.setName(next?.name ?? "");
    form.update({ job: next?.job ?? "" });
    setTemplateId(id);
    setWithRoutine(true);
  }

  return (
    <Dialog label={heading} {...motion} onClose={close} width="md" zClass="z-[60]">
      <DialogTitle>{heading}</DialogTitle>
      <DialogDescription>
        {editing ? `${editing.name} has no project yet. Choose the project it should work in before you message it.` : "A teammate that remembers its job and can work on its own."}
      </DialogDescription>
      <form
        className="mt-4 grid gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void form.save(routine);
        }}
      >
        <div className="-mx-1 grid max-h-[calc(100vh-220px)] content-start gap-3.5 overflow-x-hidden overflow-y-auto px-1 py-0.5">
          {editing ? null : (
            <Field label="Start from">
              <OptionSelect
                label="Start from"
                value={templateId}
                onValueChange={pickTemplate}
                options={[{ value: "", label: "Blank captain" }, ...CAPTAIN_TEMPLATES.map((row) => ({ value: row.id, label: row.label }))]}
              />
            </Field>
          )}
          <Field label="Name">
            <Input autoFocus value={form.name} onChange={(event) => form.setName(event.target.value)} placeholder="Ada" maxLength={48} />
          </Field>
          <Field
            label="Project"
            hint={form.projectOptions.length ? "Where this captain and its team work." : "Add a project first. Every captain works in one."}
          >
            <OptionSelect
              label="Project"
              value={form.project}
              placeholder="Choose a project"
              disabled={!form.projectOptions.length}
              onValueChange={form.setProject}
              options={form.projectOptions}
            />
          </Field>
          {!editing && form.modelOptions.length ? (
            <Field label="Model" hint="Used for messages and routines. Set the default for new captains in any captain's settings.">
              <OptionSelect label="Model" value={form.model} onValueChange={form.setModel} options={form.modelOptions} />
            </Field>
          ) : null}
          {!editing ? (
            <Field label="Job" hint="Standing instructions this captain follows in every conversation.">
              <Textarea rows={4} maxLength={6000} value={form.settings.job} placeholder="What is this captain responsible for?" onChange={(event) => form.update({ job: event.target.value })} />
            </Field>
          ) : null}
          {!editing && template?.routine ? (
            <Toggle on={withRoutine} onChange={setWithRoutine} label={`Routine: ${template.routine.title}`} hint={triggerLabel(template.routine.trigger)} />
          ) : null}
          <div className="grid gap-1.5">
            <span className="text-[12px] font-medium text-muted">Avatar</span>
            <AvatarPicker look={form.look} onChange={form.setLook} />
          </div>
        </div>
        <DialogFooter>
          {editing ? (
            <Button variant="danger" className="mr-auto" onClick={() => setCaptainDeleteTarget(editing)}>
              Delete
            </Button>
          ) : null}
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!form.ready}>
            {editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
