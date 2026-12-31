/** What the servers dialog is protecting from an accidental close. */
export type ServersHold =
  | { kind: "free" }
  /** The add-server flow, or the change-address flow when `moving` names a server. `deeper` is past the first step. */
  | { kind: "setup"; moving: string | null; stage: SetupStage; deeper: boolean }
  /** The name field is being edited. */
  | { kind: "rename"; name: string; changed: boolean };

/** `blank` has nothing typed yet. `keys` comes after the server is saved. */
export type SetupStage = "blank" | "draft" | "keys" | "working";

/** A click beside the dialog, Escape, or the close button and app shortcuts. */
export type DismissBy = "backdrop" | "escape" | "close";

/**
 * `close` lets the dialog go. `ask` wants a confirmation first. `wait` refuses
 * while work is running. `step` hands the attempt to the edit itself.
 */
export type DismissAnswer = "close" | "ask" | "wait" | "step";

export const FREE: ServersHold = { kind: "free" };

export function dismissAnswer(hold: ServersHold, by: DismissBy): DismissAnswer {
  if (hold.kind === "free") return "close";
  if (hold.kind === "rename") {
    if (by === "escape") return "step";
    if (hold.changed) return "ask";
    // A click beside the dialog only leaves the field.
    return by === "backdrop" ? "step" : "close";
  }
  if (hold.stage === "working") return by === "escape" ? "step" : "wait";
  // Escape walks back through the flow. It asks only where it would drop something.
  if (by === "escape") return hold.stage === "keys" || (hold.stage === "draft" && !hold.deeper) ? "ask" : "step";
  return "ask";
}

/** True when shortcuts and other screens must not take this dialog away. */
export function holdsOverlay(hold: ServersHold): boolean {
  return dismissAnswer(hold, "close") !== "close";
}

export function setupStage(input: {
  phase: "choose" | "trust" | "review" | "keys";
  checking: boolean;
  working: boolean;
  host: string;
  password: string;
  user: string;
  port: string;
  startUser: string;
  startPort: number;
}): SetupStage {
  if (input.working) return "working";
  if (input.phase === "keys") return "keys";
  if (input.phase !== "choose" || input.checking) return "draft";
  const user = input.user.trim();
  const typed =
    Boolean(input.host.trim() || input.password.trim()) ||
    (user !== "" && user !== input.startUser.trim()) ||
    input.port !== String(input.startPort);
  return typed ? "draft" : "blank";
}

export type LeavePrompt = { title: string; text: string; stay: string; leave: string | null };

/** Wording for the confirmation. `leave` is null when the only choice is to wait. */
export function leavePrompt(hold: ServersHold): LeavePrompt {
  if (hold.kind === "rename") {
    return {
      title: "Discard the new name?",
      text: `This server keeps the name ${hold.name}.`,
      stay: "Keep editing",
      leave: "Discard",
    };
  }
  const moving = hold.kind === "setup" ? hold.moving : null;
  const stage = hold.kind === "setup" ? hold.stage : "blank";
  if (stage === "working") {
    return {
      title: moving ? `Still updating ${moving}` : "Still setting up this server",
      text: "Wait until this step has finished before leaving.",
      stay: "OK",
      leave: null,
    };
  }
  if (stage === "keys") {
    return {
      title: "Leave without sending keys?",
      text: "The server is added. You can copy keys later from its page.",
      stay: "Keep going",
      leave: "Leave",
    };
  }
  if (moving) {
    return {
      title: `Stop editing ${moving}?`,
      text: stage === "blank" ? "Its address and login stay as they are." : "What you entered is lost. Its address and login stay as they are.",
      stay: "Keep editing",
      leave: "Discard",
    };
  }
  return {
    title: "Stop adding this server?",
    text: stage === "blank" ? "No server has been added yet." : "What you entered is lost, and the server is not added.",
    stay: "Keep going",
    leave: "Discard",
  };
}
