import {
  pullRequestButtonLabel,
  pullRequestCanSend,
  type PullRequestFields,
  type PullRequestOffer,
} from "../../lib/pull-request-offer";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { GitButton, gitFieldClass, GitIconButton, GitSpinner } from "./gitBits";

/** The editable commit message and pull request text. Not a second viewer. */
export function OpenPullRequest({
  offer,
  onDismiss,
  onChange,
  onSubmit,
  onOpen,
}: {
  offer: PullRequestOffer;
  onDismiss: () => void;
  onChange: (patch: Partial<PullRequestFields>) => void;
  onSubmit: () => void;
  onOpen: (url: string) => void;
}) {
  if (offer.phase === "closed") return null;
  if (offer.phase === "loading") {
    return (
      <p role="status" className="flex items-center gap-2 px-2 py-2 text-[12px] text-muted">
        <span className="flex w-3.5 justify-center">
          <GitSpinner />
        </span>
        Preparing the pull request…
      </p>
    );
  }
  if (offer.phase === "stopped") {
    return (
      <div className="my-1 flex items-start gap-1 rounded-[8px] bg-err/10 py-1 pr-1 pl-2.5">
        <p className="min-w-0 flex-1 py-1 text-[12px] leading-[1.4] break-words text-err">{offer.message}</p>
        <GitIconButton label="Close" icon="xmark" small onClick={onDismiss} />
      </div>
    );
  }
  if (offer.phase === "existing") {
    return (
      <div className="my-1 rounded-[10px] bg-wash p-2.5">
        <p className="text-[12px] text-ink">This branch already has an open pull request.</p>
        <p className="mt-0.5 truncate text-[12px] text-muted">
          #{offer.number} {offer.title}
        </p>
        <div className="mt-2.5 flex items-center justify-end gap-1">
          <GitButton onClick={onDismiss}>Close</GitButton>
          <GitButton primary onClick={() => onOpen(offer.url)}>View pull request</GitButton>
        </div>
      </div>
    );
  }

  const sending = offer.phase === "sending";
  const message = offer.phase === "failed" ? offer.message : "";
  return (
    <form
      className="grid gap-1.5 pt-2 pb-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (pullRequestCanSend(offer)) onSubmit();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey) || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.currentTarget.requestSubmit();
      }}
    >
      <h2 className="flex items-center gap-2 px-2 pb-0.5 text-[12px] font-medium text-ink">
        <Symbol name="arrow.triangle.pull" className="size-3.5 text-muted" />
        New pull request
      </h2>
      <input
        value={offer.title}
        aria-label="Pull request title"
        placeholder="Title"
        disabled={sending}
        autoFocus
        onChange={(event) => onChange({ title: event.target.value })}
        className={gitFieldClass}
      />
      <textarea
        value={offer.body}
        aria-label="Pull request description"
        placeholder="Description"
        rows={4}
        disabled={sending}
        onChange={(event) => onChange({ body: event.target.value })}
        className={`${gitFieldClass} max-h-60 min-h-16 resize-y`}
      />
      {offer.dirty ? (
        <label className="mt-1 grid gap-1">
          <span className="px-1 text-[11px] text-muted">Commit message</span>
          <textarea
            value={offer.commit}
            placeholder="Commit message"
            rows={2}
            disabled={sending}
            onChange={(event) => onChange({ commit: event.target.value })}
            className={`${gitFieldClass} resize-none`}
          />
        </label>
      ) : null}
      {message ? <p className="px-1 text-[12px] leading-[1.4] break-words text-err">{message}</p> : null}
      <div className="mt-0.5 flex items-center gap-1">
        <GitButton onClick={onDismiss} disabled={sending}>
          Cancel
        </GitButton>
        <button
          type="submit"
          disabled={sending || !pullRequestCanSend(offer)}
          className={`min-h-7 min-w-0 flex-1 cursor-pointer rounded-[8px] bg-accent px-3 py-1 text-on-accent hover:bg-accent-hover disabled:cursor-default disabled:bg-wash disabled:text-muted ${controlTransition} ${focusRing}`}
        >
          <span className="block text-[12px] leading-4 font-medium">{pullRequestButtonLabel(offer.dirty, sending)}</span>
        </button>
      </div>
    </form>
  );
}
