import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { BehaviorPanel, Failure, JobField, MemoryPanel, RoutinesPanel, RulesPanel, Toggle, useCaptainDetail, type RuleLists } from "../../components/CaptainSettingsPanels";
import { Symbol } from "../../components/Symbol";
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle, Field, Input, OptionSelect, Segmented } from "../../components/ui";
import { CAPTAIN_AVATAR_COLORS, CAPTAIN_AVATAR_TYPES, captainAvatarSwatch, type CaptainAvatarType } from "../../lib/captain-avatar";
import { CAPTAIN_TEMPLATES, commandLines, emptySettings, readSettings, settingsPatch, triggerLabel, type CaptainSettings } from "../../lib/captain-settings";
import { captainSettingsTarget, createCaptainOpen, setCaptainDeleteTarget, setCreateCaptainOpen, subscribeCreateCaptain } from "../../lib/create-captain";
import { useMain } from "./context";

const TYPE_LABEL: Record<CaptainAvatarType, string> = {
  wave: "Wave",
  rings: "Rings",
  crest: "Crest",
  spark: "Spark",
};

type Tab = "general" | "behavior" | "rules" | "routines" | "memory";
const TABS: { id: Tab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "behavior", label: "Behavior" },
  { id: "rules", label: "Approvals" },
  { id: "routines", label: "Routines" },
  { id: "memory", label: "Memory" },
];
const NO_LISTS: RuleLists = { allow: "", ask: "" };

/** Name, project, and avatar for a new captain, and everything about an existing one. */
export function CreateCaptainDialog() {
  const open = useSyncExternalStore(subscribeCreateCaptain, createCaptainOpen, () => false);
  const editing = useSyncExternalStore(subscribeCreateCaptain, captainSettingsTarget, () => null);
  const { allProjectGroups, createCaptain, updateCaptain, models, workspace } = useMain();
  const fromProject = useRef("");
  const [name, setName] = useState("");
  const [project, setProject] = useState("");
  const [avatar, setAvatar] = useState<CaptainAvatarType>("wave");
  const [color, setColor] = useState("blue");
  const [seed, setSeed] = useState(1);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>("general");
  const [templateId, setTemplateId] = useState("");
  const [withRoutine, setWithRoutine] = useState(true);
  const [settings, setSettings] = useState<CaptainSettings>(emptySettings);
  const [base, setBase] = useState<CaptainSettings | null>(null);
  const [lists, setLists] = useState<RuleLists>(NO_LISTS);
  const { detail, error } = useCaptainDetail(open && editing?.project ? editing.id : "", editing?.project ?? "", editing?.name ?? "");

  useEffect(() => {
    if (!open) return;
    fromProject.current = editing?.project ?? "";
    setName(editing?.name ?? "");
    setProject(editing?.project ?? "");
    setAvatar(editing?.avatar ?? "wave");
    setColor(editing?.color ?? "blue");
    setSeed(editing ? editing.seed : 1);
    setBusy(false);
    setTab(editing?.tab ?? "general");
    setTemplateId("");
    setWithRoutine(true);
    setSettings(emptySettings());
    setBase(null);
    setLists(NO_LISTS);
  }, [open, editing]);

  // Take the stored settings once, so later refreshes don't undo edits.
  useEffect(() => {
    if (!detail || base) return;
    const loaded = readSettings(detail.captain.settings);
    setBase(loaded);
    setSettings(loaded);
    setLists({ allow: loaded.rules.allow_commands.join("\n"), ask: loaded.rules.ask_commands.join("\n") });
  }, [detail, base]);

  if (!open) return null;

  const projects = allProjectGroups.filter((row) => row.path && row.name);
  const ready = name.trim().length > 0 && !busy;
  const template = CAPTAIN_TEMPLATES.find((row) => row.id === templateId);
  const routine = withRoutine && project ? (template?.routine ?? null) : null;
  const update = (patch: Partial<CaptainSettings>) => setSettings((now) => ({ ...now, ...patch }));

  function pickTemplate(id: string) {
    const next = CAPTAIN_TEMPLATES.find((row) => row.id === id);
    if (!name.trim() || name === template?.name) setName(next?.name ?? "");
    if (next) {
      setAvatar(next.avatar);
      const guess = projects.find((row) => row.path === workspace) ?? projects[0];
      if (!project && guess) setProject(guess.path);
    }
    update({ job: next?.job ?? "" });
    setTemplateId(id);
    setWithRoutine(true);
  }

  async function save() {
    const title = name.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      const edited: CaptainSettings = {
        ...settings,
        job: settings.job.trim(),
        rules: { ...settings.rules, allow_commands: commandLines(lists.allow), ask_commands: commandLines(lists.ask) },
      };
      const saved = editing
        ? await updateCaptain({
            id: editing.id,
            name: title,
            project,
            avatar,
            color,
            seed,
            from: fromProject.current,
            settings: base ? settingsPatch({ ...base, job: base.job.trim() }, edited) : undefined,
          })
        : await createCaptain({ name: title, project, avatar, color, seed, settings: project ? settingsPatch(emptySettings(), edited) : undefined, routine });
      if (saved) setCreateCaptainOpen(false);
    } finally {
      setBusy(false);
    }
  }

  const heading = editing ? "Captain settings" : "Create captain";
  const full = Boolean(editing?.project);
  const shown: Tab = full ? tab : "general";

  return (
    <Dialog label={heading} onClose={() => setCreateCaptainOpen(false)} width={full ? "lg" : "md"} zClass="z-[60]">
      <DialogTitle>{heading}</DialogTitle>
      {full ? (
        <div className="mt-3 flex">
          <Segmented label="Captain settings" value={tab} options={TABS} onChange={setTab} />
        </div>
      ) : (
        <DialogDescription>
          {editing ? "Give this captain a project to add a job, routines, and memory." : "A teammate that remembers its job and can work on its own."}
        </DialogDescription>
      )}
      <form
        className="mt-4 grid gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        onKeyDown={(event) => {
          if (shown !== "general" && event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
        }}
      >
        <div className={`-mx-1 grid content-start gap-3 overflow-x-hidden overflow-y-auto px-1 py-0.5 ${full ? "h-[min(460px,calc(100vh-220px))]" : "max-h-[calc(100vh-200px)]"}`}>
          {shown !== "general" && editing ? (
            error ? (
              <Failure text={error} />
            ) : !detail || !base ? (
              <p className="m-0 text-[13px] text-muted">Loading…</p>
            ) : shown === "behavior" ? (
              <BehaviorPanel home={editing.project} settings={settings} models={models ?? []} onChange={update} />
            ) : shown === "rules" ? (
              <RulesPanel rules={settings.rules} lists={lists} onChange={(rules) => update({ rules })} onLists={setLists} />
            ) : shown === "routines" ? (
              <RoutinesPanel id={editing.id} routines={detail.routines} remote={detail.captain.remote} />
            ) : (
              <MemoryPanel id={editing.id} memories={detail.memories} />
            )
          ) : (
            <>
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
                <Input
                  autoFocus
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Ada"
                  maxLength={48}
                />
              </Field>
              <Field label="Project">
                <OptionSelect
                  label="Project"
                  value={project}
                  placeholder="No project"
                  onValueChange={setProject}
                  options={[
                    { value: "", label: "No project" },
                    ...projects.map((row) => ({ value: row.path, label: row.name })),
                  ]}
                />
              </Field>
              {!editing && project ? <JobField value={settings.job} onChange={(job) => update({ job })} /> : null}
              {!editing && project && template?.routine ? (
                <Toggle on={withRoutine} onChange={setWithRoutine} label={`Routine: ${template.routine.title}`} hint={triggerLabel(template.routine.trigger)} />
              ) : null}
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-muted">Avatar</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setSeed((current) => current + 1 + (Date.now() % 97))}
                  >
                    <Symbol name="arrow.clockwise" className="size-3.5" />
                    Regenerate
                  </Button>
                </div>
                <div className="flex gap-2">
                  {CAPTAIN_AVATAR_TYPES.map((type) => {
                    const selected = type === avatar;
                    return (
                      <button
                        key={type}
                        type="button"
                        aria-label={TYPE_LABEL[type]}
                        aria-pressed={selected}
                        onClick={() => setAvatar(type)}
                        className={`flex cursor-pointer flex-col items-center gap-1 rounded-[10px] px-2 py-1.5 ${
                          selected ? "bg-select" : "hover:bg-wash"
                        }`}
                      >
                        <CaptainAvatar
                          still
                          type={type}
                          color={color}
                          seed={seed}
                          className="size-9 rounded-full [image-rendering:pixelated]"
                        />
                        <span className="text-[10px] text-muted">{TYPE_LABEL[type]}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5" role="listbox" aria-label="Avatar color">
                  {CAPTAIN_AVATAR_COLORS.map((swatch) => {
                    const selected = swatch.id === color;
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        aria-label={swatch.name}
                        title={swatch.name}
                        onClick={() => setColor(swatch.id)}
                        className={`size-5 cursor-pointer rounded-full ${selected ? "ring-2 ring-ink ring-offset-2 ring-offset-canvas" : "hover:ring-2 hover:ring-line"}`}
                        style={{ background: captainAvatarSwatch(swatch) }}
                      />
                    );
                  })}
                </div>
              </div>
            </>
          )}
        </div>
        {shown === "routines" || shown === "memory" ? (
          <p className="m-0 text-[12px] text-muted">Changes on this tab apply right away.</p>
        ) : null}
        <DialogFooter>
          {editing ? (
            <Button
              type="button"
              variant="danger"
              className="mr-auto"
              onClick={() => setCaptainDeleteTarget(editing)}
            >
              Delete
            </Button>
          ) : null}
          <Button type="button" onClick={() => setCreateCaptainOpen(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!ready}>
            {editing ? "Save" : "Create"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
