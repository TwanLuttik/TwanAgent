import { useState } from "react";
import { Button } from "./Button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle, Field, Input } from "./ui";

export function GroupProjectsDialog({
  count,
  onCancel,
  onConfirm,
}: {
  count: number;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const trimmed = name.trim();
  return (
    <Dialog label="Group projects" onClose={onCancel} width="sm">
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          if (trimmed) onConfirm(trimmed);
        }}
      >
        <DialogTitle>Group {count} projects</DialogTitle>
        <DialogDescription>The folders stay where they are. A new chat in the group can read and edit all of them.</DialogDescription>
        <Field label="Group name" className="mt-3">
          <Input autoFocus value={name} onChange={(ev) => setName(ev.target.value)} placeholder="Group name" />
        </Field>
        <DialogFooter>
          <Button type="button" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!trimmed}>
            Group projects
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

export function RemoveGroupDialog({
  name,
  chats,
  onCancel,
  onConfirm,
}: {
  name: string;
  chats: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const chatLabel = chats === 1 ? "1 chat in the group" : `${chats} chats in the group`;
  return (
    <Dialog label={`Remove ${name}`} onClose={onCancel} width="sm">
      <DialogTitle>Remove {name}?</DialogTitle>
      <DialogDescription>
        This deletes the group and {chatLabel}. The project folders and their own chats stay.
      </DialogDescription>
      <DialogFooter>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" variant="danger-fill" onClick={onConfirm}>
          Remove group
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
