/** One step of opening a pull request. The sheet is not a second flag beside this. */
export type PullRequestFields = {
  title: string;
  body: string;
  commit: string;
  dirty: boolean;
};

export type PullRequestOffer =
  | { phase: "closed" }
  | { phase: "loading" }
  | { phase: "stopped"; message: string }
  | { phase: "existing"; number: number; title: string; url: string }
  | ({ phase: "edit" } & PullRequestFields)
  | ({ phase: "sending" } & PullRequestFields)
  | ({ phase: "failed"; message: string } & PullRequestFields);

export type PullRequestDraftInput = PullRequestFields & {
  existing: { number: number; title: string; url: string } | null;
};

export function pullRequestOfferClosed(): PullRequestOffer {
  return { phase: "closed" };
}

/** Start a draft unless one is already on screen or in flight. */
export function pullRequestOfferBegin(current: PullRequestOffer): PullRequestOffer {
  if (
    current.phase === "loading" ||
    current.phase === "sending" ||
    current.phase === "edit" ||
    current.phase === "failed"
  ) {
    return current;
  }
  return { phase: "loading" };
}

export function pullRequestOfferFromDraft(draft: PullRequestDraftInput): PullRequestOffer {
  const existing = draft.existing;
  if (existing && existing.number > 0 && existing.url) {
    return {
      phase: "existing",
      number: existing.number,
      title: existing.title,
      url: existing.url,
    };
  }
  return {
    phase: "edit",
    title: draft.title,
    body: draft.body,
    commit: draft.commit,
    dirty: draft.dirty,
  };
}

export function pullRequestOfferStop(message: string): PullRequestOffer {
  return { phase: "stopped", message };
}

export function pullRequestOfferChange(
  current: PullRequestOffer,
  patch: Partial<PullRequestFields>,
): PullRequestOffer {
  if (current.phase !== "edit" && current.phase !== "failed") return current;
  return {
    phase: "edit",
    title: patch.title ?? current.title,
    body: patch.body ?? current.body,
    commit: patch.commit ?? current.commit,
    dirty: current.dirty,
  };
}

export function pullRequestOfferSend(current: PullRequestOffer): PullRequestOffer {
  if (current.phase !== "edit" && current.phase !== "failed") return current;
  return {
    phase: "sending",
    title: current.title,
    body: current.body,
    commit: current.commit,
    dirty: current.dirty,
  };
}

export function pullRequestOfferFail(current: PullRequestOffer, message: string): PullRequestOffer {
  if (current.phase !== "sending" && current.phase !== "edit" && current.phase !== "failed") {
    return current;
  }
  return {
    phase: "failed",
    message,
    title: current.title,
    body: current.body,
    commit: current.commit,
    dirty: current.dirty,
  };
}

export function pullRequestCanSend(offer: PullRequestOffer): boolean {
  if (offer.phase !== "edit" && offer.phase !== "failed") return false;
  if (!offer.title.trim()) return false;
  if (offer.dirty && !offer.commit.trim()) return false;
  return true;
}

export function pullRequestButtonLabel(dirty: boolean, sending: boolean): string {
  if (sending) return "Working…";
  return dirty ? "Commit, push, and open pull request" : "Push and open pull request";
}

/** An open or draft request is the one we must not open again. */
export function pullRequestIsOpen(state: string | null | undefined): boolean {
  return state === "open" || state === "draft";
}
