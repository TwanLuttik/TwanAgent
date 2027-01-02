import { createContext, useContext, useState } from "react";
import type { ModelControls } from "../hooks/useModelSettings";
import type { ConfigActions } from "../hooks/useSettings";
import type { ConfigStart } from "../lib/stack";
import type { Captain, CaptainConfig, CaptainTools, ModelGroup } from "../protocol/types";

export type Editing = {
  config: CaptainConfig;
  captain: Captain;
  act: ConfigActions;
  /** False while the host is away. */
  online: boolean;
  running: boolean;
  model: ModelControls | null;
  modelLoading: boolean;
  /** Why the model couldn't be read. */
  modelError: string;
  reloadModel: () => void;
  reload: () => void;
  groups: ModelGroup[] | undefined;
  tools: CaptainTools | null;
  toolsError: string;
  go: (to: ConfigStart) => void;
  show?: string;
};

export const EditContext = createContext<Editing>(null!);
export const useEdit = () => useContext(EditContext);

/**
 * Text being edited. Until touched it follows what is stored; afterwards a
 * refresh from the host leaves it alone.
 */
export function useEdited(stored: string) {
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? stored;
  return {
    value,
    dirty: draft !== null && draft.trim() !== stored.trim(),
    set: (v: string) => setDraft(v),
    reset: () => setDraft(null),
  };
}
