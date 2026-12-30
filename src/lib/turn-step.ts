import type { ConversationActivity } from "./core.ts";
import { conversationActivityLabel } from "./tool-text.ts";

/** Phases of one model call. None of them is a tool. */
export const MODEL_PHASES = {
  waiting: "Waiting for the model",
  queued: "Queued behind other Grok chats",
  thinking: "Thinking",
  writing: "Writing a reply",
  tooling: "Preparing a tool call",
  compacting: "Compacting the conversation",
} as const;

const PHASES: ReadonlySet<string> = new Set(Object.values(MODEL_PHASES));

export function isModelPhase(label: string): boolean {
  return PHASES.has(label.trim());
}

/** Output a running command appends to its status. It is still the same step. */
const PROGRESS_MARK = " — ";

/** Two labels with the same key are one step, so its clock keeps running. */
export function turnStepKey(activity: ConversationActivity | null | undefined): string {
  const label = conversationActivityLabel(activity).trim().split(PROGRESS_MARK)[0];
  // The page says Thinking before the backend reports its first wait.
  return label === "Thinking…" ? MODEL_PHASES.waiting : label;
}

type Step = { key: string; at: number; turnAt: number };
type Turns = Readonly<Record<string, { activity: ConversationActivity | null; startedAt: number }>>;

/** Start times of each live turn's current step. */
export function createStepClocks() {
  const steps = new Map<string, Step>();
  return {
    note(turns: Turns, now: number) {
      for (const id of steps.keys()) if (!turns[id]) steps.delete(id);
      for (const [id, turn] of Object.entries(turns)) {
        const key = turnStepKey(turn.activity);
        const turnAt = turn.startedAt;
        const held = steps.get(id);
        // startedAt only moves forward when a new turn replaced this one.
        if (!held || (held.turnAt > 0 && turnAt > held.turnAt)) {
          steps.set(id, { key, at: turnAt > 0 ? turnAt : now, turnAt });
        } else if (held.key !== key) {
          steps.set(id, { key, at: now, turnAt });
        } else {
          if (held.at === held.turnAt && turnAt > 0) held.at = turnAt;
          held.turnAt = turnAt;
        }
      }
    },
    get(id: string): number {
      return steps.get(id)?.at ?? 0;
    },
  };
}
