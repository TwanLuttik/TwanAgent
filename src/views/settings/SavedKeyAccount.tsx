import { useState } from "react";
import { Button } from "../../components/Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "../../components/ui/dialog";
import { Field, Input } from "../../components/ui/field";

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
}) {
  const [open, setOpen] = useState(false);
  if (!saved && !env) return null;
  return (
    <>
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <button
          type="button"
          className="min-w-0 flex-1 text-left disabled:cursor-default"
          disabled={!saved}
          onClick={() => setOpen(true)}
        >
          <p className="m-0 truncate text-[13px] text-ink">{saved ? "Saved key" : "Environment"}</p>
          <p className="m-0 truncate text-[12px] text-muted">{saved ? "API key" : envName}</p>
        </button>
      </div>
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
