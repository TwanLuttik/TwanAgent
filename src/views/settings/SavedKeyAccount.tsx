import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../../components/Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Field, Input } from "../../components/ui/field";
import { AccountRow, UseAccountButton, type RowUsage } from "./AccountRow";
import { flatFieldClass } from "./SettingsChrome";
import { thisComputer } from "./SettingsList";

/** A saved API key, shown as one account. An environment variable is the same row, read-only. */
export function SavedKeyAccount({
  saved,
  env = false,
  envName,
  placeholder,
  draft,
  onDraft,
  saving,
  onSave,
  onClear,
  offer = false,
  offerDetail = "Chats use this key by default.",
  offerNote,
  active = false,
  busy = false,
  usage,
  onUse,
}: {
  saved: boolean;
  env?: boolean;
  envName: string;
  placeholder: string;
  draft: string;
  onDraft: (value: string) => void;
  saving: boolean;
  onSave: () => void;
  onClear: () => void;
  /** Ask for a key in place. A provider without any default login cannot be used. */
  offer?: boolean;
  offerDetail?: string;
  /** Shown under the field, such as where to get a key. */
  offerNote?: ReactNode;
  active?: boolean;
  busy?: boolean;
  usage?: RowUsage;
  onUse?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!saved && !env) {
    if (!offer) return null;
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (draft.trim() && !saving) onSave();
    };
    return (
      <AccountRow kind="key" title="API key" detail={offerDetail}>
        <form className="flex items-center gap-2" onSubmit={submit}>
          <input
            type="password"
            value={draft}
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            aria-label="API key"
            onChange={(event) => onDraft(event.target.value)}
            className={`${flatFieldClass} min-w-0 flex-1 placeholder:text-muted`}
          />
          <Button type="submit" variant="primary" disabled={saving || !draft.trim()}>
            {saving ? "Saving…" : "Save key"}
          </Button>
        </form>
        {offerNote ? <div className="mt-2 text-[12px] leading-relaxed text-muted">{offerNote}</div> : null}
      </AccountRow>
    );
  }
  return (
    <>
      <AccountRow
        kind={saved ? "key" : "env"}
        title={saved ? "Saved API key" : "Environment key"}
        detail={saved ? `Stored on ${thisComputer()}` : envName}
        active={active}
        usage={usage}
        actions={
          <>
            {onUse ? <UseAccountButton busy={busy} onUse={onUse} /> : null}
            {saved ? (
              <Button size="sm" disabled={saving} onClick={() => setOpen(true)}>
                Edit
              </Button>
            ) : null}
          </>
        }
      />
      {open ? (
        <Dialog label="Saved key" onClose={() => { if (!saving) setOpen(false); }} width="sm">
          <DialogTitle>Saved key</DialogTitle>
          <DialogDescription>Paste a new key to replace this one. Clearing removes it from this app.</DialogDescription>
          <div className="mt-4">
            <Field label="API key">
              <Input
                type="password"
                value={draft}
                autoFocus
                autoComplete="off"
                placeholder={placeholder}
                aria-label="API key"
                onChange={(event) => onDraft(event.target.value)}
              />
            </Field>
          </div>
          <DialogFooter>
            <Button
              size="sm"
              variant="danger"
              className="mr-auto"
              disabled={saving}
              onClick={() => {
                onClear();
                setOpen(false);
              }}
            >
              Clear
            </Button>
            <Button size="sm" disabled={saving} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={saving || !draft.trim()}
              onClick={() => {
                onSave();
                setOpen(false);
              }}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </Dialog>
      ) : null}
    </>
  );
}
