import type { CaptainAvatarType } from "./captain-avatar.ts";

/** The captain a right-click asked to edit. Null while creating one. */
export type CaptainSettingsTarget = {
  id: string;
  name: string;
  project: string;
  avatar: CaptainAvatarType;
  color: string;
  seed: number;
  tab?: "routines" | "memory";
};

let open = false;
let editing: CaptainSettingsTarget | null = null;
let deleting: CaptainSettingsTarget | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function createCaptainOpen(): boolean {
  return open;
}

export function captainSettingsTarget(): CaptainSettingsTarget | null {
  return editing;
}

/** Create mode. Clears a captain that was being edited. */
export function setCreateCaptainOpen(next: boolean): void {
  if (open === next && editing === null) return;
  open = next;
  editing = null;
  emit();
}

/** Settings for one captain. Null closes the dialog. */
export function setCaptainSettingsOpen(target: CaptainSettingsTarget | null): void {
  if (!target) {
    if (!open && editing === null) return;
    open = false;
    editing = null;
    emit();
    return;
  }
  open = true;
  editing = target;
  emit();
}

export function captainDeleteTarget(): CaptainSettingsTarget | null {
  return deleting;
}

/** Ask to delete one captain. Null dismisses the confirm. */
export function setCaptainDeleteTarget(target: CaptainSettingsTarget | null): void {
  if (deleting === target) return;
  deleting = target;
  emit();
}

export function subscribeCreateCaptain(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}
