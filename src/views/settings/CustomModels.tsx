import { useState, type FormEvent } from "react";
import { Button } from "../../components/Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Field, Input } from "../../components/ui/field";
import { contextWindowForModel, contextWindowLabel } from "../../lib/context";
import { customModelsFor, parseContextWindow, type CustomModel, type ProviderId } from "../../lib/provider";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Group } from "./SettingsChrome";

const FALLBACK_PROBE: Record<ProviderId, string> = {
  xai: "",
  anthropic: "claude-custom",
  minimax: "MiniMax-custom",
  openai: "gpt-custom",
  deepseek: "deepseek-custom",
};

type OpenDialog = { kind: "add" } | { kind: "rename"; row: CustomModel };

/** Model ids the user added to one provider. */
export function CustomModels({
  provider,
  title,
  onChange,
}: {
  provider: ProviderId;
  title: string;
  onChange?: () => void;
}) {
  const { setFlash } = useApp();
  const [rows, setRows] = useState<CustomModel[]>(() => customModelsFor(provider));
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [removing, setRemoving] = useState("");

  function applied(note: string) {
    setRows(customModelsFor(provider));
    setFlash({ kind: "ok", text: note });
    onChange?.();
  }

  async function remove(row: CustomModel) {
    setRemoving(row.id);
    try {
      await api.customModelRemove(row.id);
      applied(`Removed ${row.name || row.id}.`);
    } catch (err) {
      setFlash({ kind: "err", text: String(err) });
    } finally {
      setRemoving("");
    }
  }

  return (
    <>
      <Group
        title="Custom models"
        text="Add a model ID that the model menu doesn't list."
        action={
          <Button size="sm" onClick={() => setDialog({ kind: "add" })}>
            Add model
          </Button>
        }
        scroll={rows.length > 6}
      >
        {rows.length === 0 ? <p className="m-0 px-3.5 py-2.5 text-[12px] text-muted">No custom models yet.</p> : null}
        {rows.map((row) => (
          <div key={row.id} className="flex items-center gap-3 px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate text-[13px] text-ink">{row.name || row.id}</p>
              <p className="m-0 truncate text-[12px] text-muted">
                {row.name ? `${row.id} · ` : ""}
                {contextWindowLabel(contextWindowForModel(row.id, row.context_window))} context
                {row.context_window ? "" : " (default)"}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                size="sm"
                aria-label={`Rename ${row.id}`}
                disabled={removing !== ""}
                onClick={() => setDialog({ kind: "rename", row })}
              >
                Rename
              </Button>
              <Button
                size="sm"
                aria-label={`Remove ${row.id}`}
                disabled={removing !== ""}
                onClick={() => void remove(row)}
              >
                {removing === row.id ? "Removing…" : "Remove"}
              </Button>
            </div>
          </div>
        ))}
      </Group>
      {dialog?.kind === "add" ? (
        <AddModelDialog
          provider={provider}
          title={title}
          onClose={() => setDialog(null)}
          onAdded={(label) => {
            setDialog(null);
            applied(`Added ${label}.`);
          }}
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <RenameModelDialog
          row={dialog.row}
          onClose={() => setDialog(null)}
          onRenamed={(label) => {
            setDialog(null);
            applied(`Renamed to ${label}.`);
          }}
        />
      ) : null}
    </>
  );
}

function DisplayNameField({
  value,
  onChange,
  placeholder = "Same as the model ID",
  hint,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  autoFocus?: boolean;
}) {
  return (
    <Field label="Display name (optional)" hint={hint}>
      <Input
        value={value}
        autoFocus={autoFocus}
        autoComplete="off"
        maxLength={80}
        placeholder={placeholder}
        aria-label="Display name"
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function RenameModelDialog({
  row,
  onClose,
  onRenamed,
}: {
  row: CustomModel;
  onClose: () => void;
  onRenamed: (label: string) => void;
}) {
  const [name, setName] = useState(row.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = name.trim();
  const changed = label !== row.name;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setError("");
    try {
      await api.customModelRename(row.id, label);
    } catch (err) {
      setError(String(err));
      setBusy(false);
      return;
    }
    onRenamed(label || row.id);
  }

  return (
    <Dialog
      label="Rename model"
      width="sm"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <DialogTitle>Rename model</DialogTitle>
      <DialogDescription>
        The model ID <span className="[overflow-wrap:anywhere]">{row.id}</span> stays the same.
      </DialogDescription>
      <form onSubmit={(event) => void submit(event)}>
        <div className="mt-4 grid gap-3">
          <DisplayNameField
            value={name}
            onChange={setName}
            placeholder={row.id}
            hint="Leave blank to show the model ID."
            autoFocus
          />
          {error ? (
            <p role="alert" className="m-0 text-[12px] text-err">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={busy || !changed}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function AddModelDialog({
  provider,
  title,
  onClose,
  onAdded,
}: {
  provider: ProviderId;
  title: string;
  onClose: () => void;
  onAdded: (label: string) => void;
}) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [windowText, setWindowText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fallback = contextWindowLabel(contextWindowForModel(FALLBACK_PROBE[provider]));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const model = id.trim();
    const label = name.trim();
    if (busy || !model) return;
    const contextWindow = parseContextWindow(windowText);
    if (Number.isNaN(contextWindow) || contextWindow === 0) {
      setError("Enter a context window such as 200000, 200k, or 1m.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.customModelAdd({ provider, id: model, name: label, contextWindow });
    } catch (err) {
      setError(String(err));
      setBusy(false);
      return;
    }
    onAdded(label || model);
  }

  return (
    <Dialog
      label={`Add ${title} model`}
      width="sm"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <DialogTitle>Add {title} model</DialogTitle>
      <DialogDescription>Requests for this model go to {title}.</DialogDescription>
      <form onSubmit={(event) => void submit(event)}>
        <div className="mt-4 grid gap-3">
          <Field label="Model ID">
            <Input
              value={id}
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={200}
              placeholder="model-id"
              aria-label="Model ID"
              onChange={(event) => setId(event.target.value)}
            />
          </Field>
          <DisplayNameField value={name} onChange={setName} />
          <Field label="Context window (optional)" hint="Tokens, for example 200k or 1m.">
            <Input
              value={windowText}
              autoComplete="off"
              placeholder={`${title} default (${fallback})`}
              aria-label="Context window"
              onChange={(event) => setWindowText(event.target.value)}
            />
          </Field>
          {error ? (
            <p role="alert" className="m-0 text-[12px] text-err">
              {error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={busy || !id.trim()}>
            {busy ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
