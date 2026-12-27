import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CaptainAvatar } from "../../components/CaptainAvatar";
import { Symbol } from "../../components/Symbol";
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle, Field, Input, OptionSelect } from "../../components/ui";
import { CAPTAIN_AVATAR_COLORS, CAPTAIN_AVATAR_TYPES, captainAvatarSwatch, type CaptainAvatarType } from "../../lib/captain-avatar";
import { captainSettingsTarget, createCaptainOpen, setCaptainDeleteTarget, setCreateCaptainOpen, subscribeCreateCaptain } from "../../lib/create-captain";
import { useMain } from "./context";

const TYPE_LABEL: Record<CaptainAvatarType, string> = {
  wave: "Wave",
  rings: "Rings",
  crest: "Crest",
  spark: "Spark",
};

/** Name, project, and avatar for a new captain. None means the captain is global. */
export function CreateCaptainDialog() {
  const open = useSyncExternalStore(subscribeCreateCaptain, createCaptainOpen, () => false);
  const editing = useSyncExternalStore(subscribeCreateCaptain, captainSettingsTarget, () => null);
  const { allProjectGroups, createCaptain, updateCaptain } = useMain();
  const fromProject = useRef("");
  const [name, setName] = useState("");
  const [project, setProject] = useState("");
  const [avatar, setAvatar] = useState<CaptainAvatarType>("wave");
  const [color, setColor] = useState("blue");
  const [seed, setSeed] = useState(1);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    fromProject.current = editing?.project ?? "";
    setName(editing?.name ?? "");
    setProject(editing?.project ?? "");
    setAvatar(editing?.avatar ?? "wave");
    setColor(editing?.color ?? "blue");
    setSeed(editing ? editing.seed : 1);
    setBusy(false);
  }, [open, editing]);

  if (!open) return null;

  const projects = allProjectGroups.filter((row) => row.path && row.name);
  const ready = name.trim().length > 0 && !busy;

  async function save() {
    const title = name.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      const saved = editing
        ? await updateCaptain({
            id: editing.id,
            name: title,
            project,
            avatar,
            color,
            seed,
            from: fromProject.current,
          })
        : await createCaptain({ name: title, project, avatar, color, seed });
      if (saved) setCreateCaptainOpen(false);
    } finally {
      setBusy(false);
    }
  }

  const heading = editing ? "Captain settings" : "Create captain";

  return (
    <Dialog label={heading} onClose={() => setCreateCaptainOpen(false)} width="md" zClass="z-[60]">
      <DialogTitle>{heading}</DialogTitle>
      <DialogDescription>
        {editing ? "Name, project, and avatar for this captain." : "A captain with no project can see across all of them."}
      </DialogDescription>
      <form
        className="mt-4 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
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
