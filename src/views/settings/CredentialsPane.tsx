import { useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/Button";
import { SecretInput } from "../../components/credentials/SecretInput";
import { ListSkeleton } from "../../components/Skeleton";
import { Symbol } from "../../components/Symbol";
import { Dialog, DialogDescription, DialogFooter, DialogTitle, useDialogPresence, useInnerEscape } from "../../components/ui/dialog";
import { Segmented } from "../../components/ui/nav";
import { OptionSelect } from "../../components/ui/option-select";
import { controlTransition, focusRing } from "../../components/ui/styles";
import { isWindows } from "../../components/WindowButtons";
import { useCredentials } from "../../hooks/useCredentials";
import { cn } from "../../lib/cn";
import { projectKey } from "../../lib/core";
import {
  accessHint,
  credentialName,
  credentialNameError,
  credentialValueError,
  credentialVariable,
  projectLabel,
  usedLabel,
  type Credential,
  type CredentialAccess,
  type CredentialDraft,
} from "../../lib/credentials";
import { formatRelativeAge } from "../../lib/relative-time";
import { settingsProjectLists } from "../../lib/settings-projects";
import { deleteCredential, saveCredential } from "../../lib/tauri";
import { withoutLinkedWorktrees } from "../../lib/worktree";
import { useMainSlice } from "../main/context";
import { detailClass, flatFieldClass, Group, labelClass, Page } from "./SettingsChrome";
import { CopyAction, EmptyState, hoverActions, RowAction, Tag, thisComputer, Tile } from "./SettingsList";

type Project = { path: string; name: string };

const BLANK: CredentialDraft = { id: "", name: "", note: "", project: "", access: "ask", value: "" };

const ACCESS: { id: CredentialAccess; label: string }[] = [
  { id: "ask", label: "Ask each time" },
  { id: "always", label: "Always allow" },
];

export function CredentialsPane() {
  const { allProjectGroups } = useMainSlice(["allProjectGroups"]);
  const projects = useMemo(
    () =>
      settingsProjectLists(withoutLinkedWorktrees(allProjectGroups))
        .local.filter((row) => !row.missing)
        .map(({ path, name }) => ({ path, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allProjectGroups],
  );
  return <CredentialsList projects={projects} />;
}

export function CredentialsList({ projects }: { projects: Project[] }) {
  const { rows, error, reload } = useCredentials();
  /** The saved credential being edited in its row. */
  const [draft, setDraft] = useState<CredentialDraft | null>(null);
  const [adding, setAdding] = useState(false);
  const { mounted, motion } = useDialogPresence(adding);
  const opener = useRef<HTMLElement | null>(null);
  const [removing, setRemoving] = useState("");
  const [failure, setFailure] = useState("");
  const windows = isWindows();

  const nameOf = (path: string) => (path && projects.find((row) => projectKey(row.path) === projectKey(path))?.name) || projectLabel(path);
  const add = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRemoving("");
    setDraft(null);
    setAdding(true);
  };
  const close = () => {
    setAdding(false);
    if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
  };

  async function remove(id: string) {
    setFailure("");
    try {
      await deleteCredential(id);
      setRemoving("");
      await reload();
    } catch (e) {
      setFailure(String(e));
    }
  }

  return (
    <Page
      title="Credentials"
      text={`API keys, tokens, and passwords for the commands agents run. Values stay on ${thisComputer()}. Agents only know the names, and values are hidden from command output.`}
      action={
        rows?.length ? (
          <Button size="sm" variant="primary" onClick={add}>
            Add
          </Button>
        ) : null
      }
    >
      {error || failure ? (
        <p role="alert" className="m-0 rounded-[10px] bg-err/10 px-3 py-2 text-[12px] text-err">
          {error || failure}
        </p>
      ) : null}
      {mounted ? (
        <Editor
          start={BLANK}
          projects={projects}
          motion={motion}
          onCancel={close}
          onSaved={async () => {
            await reload();
            close();
          }}
        />
      ) : null}
      {rows == null ? (
        <ListSkeleton label="Loading credentials" rows={3} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon="key"
          title="No credentials yet"
          text="Add one here, or let an agent ask for it in chat when a command needs it."
        >
          <Button size="sm" variant="primary" onClick={add}>
            Add credential
          </Button>
        </EmptyState>
      ) : (
        <Group title="Saved" note={String(rows.length)}>
          {rows.map((row) =>
            draft?.id === row.id ? (
              <div key={row.id}>
                <Editor
                  start={draft}
                  projects={projects}
                  onCancel={() => setDraft(null)}
                  onSaved={async () => {
                    await reload();
                    setDraft(null);
                  }}
                />
              </div>
            ) : (
              <CredentialRow
                key={row.id}
                row={row}
                project={nameOf(row.project)}
                variable={credentialVariable(row.name, windows)}
                removing={removing === row.id}
                onEdit={() => {
                  setRemoving("");
                  setDraft({ id: row.id, name: row.name, note: row.note, project: row.project, access: row.access === "always" ? "always" : "ask", value: "" });
                }}
                onRemove={(on) => setRemoving(on ? row.id : "")}
                onDelete={() => void remove(row.id)}
              />
            ),
          )}
        </Group>
      )}
      <Group title="How agents use them">
        <Note icon="terminal" title="Passed to one command at a time">
          A command gets a value as an environment variable, such as <code className="font-mono text-ink/80">{credentialVariable("NPM_TOKEN", windows)}</code>, only when it asks for that name.
        </Note>
        <Note icon="settings.permissions" title="You approve each use">
          The chat shows the full command before it runs. Choose Always allow for credentials agents may use while you're away.
        </Note>
        <Note icon="lock" title="Hidden, but trust the command">
          Values are masked in output and can't be viewed again here. A command you approve can still send them elsewhere.
        </Note>
      </Group>
    </Page>
  );
}

function Note({ icon, title, children }: { icon: string; title: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-3.5 py-2">
      <Symbol name={icon} className="mt-0.5 size-4 shrink-0 text-muted" />
      <div className="min-w-0">
        <p className={cn("m-0", labelClass)}>{title}</p>
        <p className={cn("mb-0", detailClass)}>{children}</p>
      </div>
    </div>
  );
}

function CredentialRow({
  row,
  project,
  variable,
  removing,
  onEdit,
  onRemove,
  onDelete,
}: {
  row: Credential;
  project: string;
  variable: string;
  removing: boolean;
  onEdit: () => void;
  onRemove: (on: boolean) => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, removing, () => onRemove(false));
  return (
    <div ref={ref} className={cn("group/row flex min-h-12 items-center gap-3 rounded-[8px] px-3.5 py-2 hover:bg-wash", controlTransition)}>
      <Tile icon="key" />
      <button type="button" onClick={onEdit} aria-label={`Edit ${row.name}`} className={cn("min-w-0 flex-1 cursor-pointer rounded-[4px] text-left", focusRing)}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[12.5px] leading-[1.35] font-medium text-ink">{row.name}</span>
          {row.access === "always" ? <Tag tone="accent" title={accessHint("all", "always")}>Always allowed</Tag> : null}
        </span>
        <span className={cn("block truncate", detailClass)} title={row.note || row.project || undefined}>
          {[project, usedLabel(row.used_at, formatRelativeAge), row.note].filter(Boolean).join(" · ")}
        </span>
      </button>
      {removing ? (
        <div className="flex shrink-0 gap-1.5">
          <Button size="sm" onClick={() => onRemove(false)}>
            Cancel
          </Button>
          <Button size="sm" variant="danger" onClick={onDelete}>
            Delete
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-0.5">
          <CopyAction text={variable} label={`Copy ${variable}`} className={hoverActions} />
          <RowAction icon="pencil" label="Edit" className={hoverActions} onClick={onEdit} />
          <RowAction icon="trash" label="Delete" danger className={hoverActions} onClick={() => onRemove(true)} />
        </div>
      )}
    </div>
  );
}

function Labeled({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <span className="text-[12px] font-medium text-muted">{label}</span>
      {children}
      {hint ? <span className="text-[12px] leading-snug text-muted">{hint}</span> : null}
    </div>
  );
}

function Editor({
  start,
  projects,
  motion,
  onCancel,
  onSaved,
}: {
  start: CredentialDraft;
  projects: Project[];
  /** Set to show the form in its own dialog instead of inline. */
  motion?: ReturnType<typeof useDialogPresence>["motion"];
  onCancel: () => void;
  onSaved: () => Promise<void>;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useInnerEscape(ref, !busy && !motion, onCancel);
  const set = (patch: Partial<CredentialDraft>) => {
    setDraft((now) => ({ ...now, ...patch }));
    setError("");
  };

  const known = projects.find((row) => start.project && projectKey(row.path) === projectKey(start.project));
  const options = [
    { value: "", label: "All projects" },
    ...(start.project && !known ? [{ value: start.project, label: projectLabel(start.project) }] : []),
    ...projects.map((row) => ({ value: row === known ? start.project : row.path, label: row.name })),
  ];
  const name = credentialName(draft.name);
  const variable = credentialVariable(name || "NPM_TOKEN", isWindows());

  async function save() {
    if (busy) return;
    const wrong = credentialNameError(draft.name) || (draft.id && !draft.value.trim() ? "" : credentialValueError(draft.value));
    if (wrong) {
      setError(wrong);
      return;
    }
    setBusy(true);
    try {
      await saveCredential({ ...draft, name });
      await onSaved();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }

  const pair = cn("grid gap-4", !motion && "sm:grid-cols-2");
  const fields = (
    <>
      <div className={pair}>
        <Labeled label="Name" hint={<>Commands read it as <code className="font-mono break-all">{variable}</code></>}>
          <input
            aria-label="Name"
            className={cn(flatFieldClass, "w-full font-mono placeholder:text-muted")}
            placeholder="NPM_TOKEN"
            autoFocus={!start.id}
            spellCheck={false}
            autoComplete="off"
            maxLength={64}
            value={draft.name}
            onChange={(event) => set({ name: event.target.value.replace(/^\$+/, "").replace(/[ .-]/g, "_").toUpperCase() })}
          />
        </Labeled>
        <Labeled label="Value" hint={draft.id ? "Leave empty to keep the saved value." : "Can't be viewed again after saving."}>
          <div className="flex">
            <SecretInput
              compact
              label="Value"
              value={draft.value}
              autoFocus={Boolean(start.id)}
              placeholder={draft.id ? "Replace the saved value" : "Paste or type the value"}
              onChange={(value) => set({ value })}
              onEnter={() => void save()}
            />
          </div>
        </Labeled>
      </div>
      <Labeled label="Note" hint="Agents read this to know what it's for.">
        <input
          aria-label="Note"
          className={cn(flatFieldClass, "w-full placeholder:text-muted")}
          placeholder="Publishes packages to npm"
          maxLength={200}
          autoComplete="off"
          value={draft.note}
          onChange={(event) => set({ note: event.target.value })}
        />
      </Labeled>
      <div className={pair}>
        <Labeled label="Available in" hint={draft.project ? "Includes its worktrees." : undefined}>
          <OptionSelect flat label="Available in" value={draft.project} options={options} onValueChange={(project) => set({ project })} />
        </Labeled>
        <Labeled label="Access" hint={accessHint("all", draft.access)}>
          <div className="-ml-1 flex min-h-8 items-center">
            <Segmented look="flat" label="Access" value={draft.access} options={ACCESS} onChange={(access) => set({ access })} />
          </div>
        </Labeled>
      </div>
    </>
  );
  const actions = (
    <>
      <p role="alert" className="m-0 min-w-0 flex-1 text-[12px] text-err">
        {error}
      </p>
      <Button size="sm" disabled={busy} onClick={onCancel}>
        Cancel
      </Button>
      <Button size="sm" variant="primary" type="submit" disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </Button>
    </>
  );
  const form = (
    <form
      ref={ref}
      className={motion ? "mt-3.5" : "mx-3.5 my-1.5 grid gap-4 rounded-[12px] bg-ink/[0.03] p-4"}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {motion ? (
        <>
          <div className="-mx-1 grid max-h-[calc(100vh-220px)] content-start gap-4 overflow-x-hidden overflow-y-auto px-1 py-0.5">{fields}</div>
          <DialogFooter>{actions}</DialogFooter>
        </>
      ) : (
        <>
          {fields}
          <div className="flex items-center justify-end gap-2">{actions}</div>
        </>
      )}
    </form>
  );
  if (!motion) return form;

  const cancel = () => {
    if (!busy) onCancel();
  };
  return (
    <Dialog
      label="New credential"
      {...motion}
      onClose={cancel}
      onBackdrop={(event) => {
        event.preventDefault();
        // A stray click keeps what was typed. Cancel and Escape still close.
        if (!draft.name && !draft.value && !draft.note) cancel();
      }}
    >
      <DialogTitle>New credential</DialogTitle>
      <DialogDescription>Saved on {thisComputer()}. Agents only know its name.</DialogDescription>
      {form}
    </Dialog>
  );
}
