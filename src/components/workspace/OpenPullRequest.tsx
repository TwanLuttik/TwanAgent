import {
  pullRequestButtonLabel,
  pullRequestCanSend,
  type PullRequestFields,
  type PullRequestOffer,
} from "../../lib/pull-request-offer";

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
    return <p className="px-2 pt-2 text-[12px] text-muted">Preparing the pull request…</p>;
  }
  if (offer.phase === "stopped") {
    return (
      <div className="px-2 pt-2">
        <p className="text-[12px] text-err">{offer.message}</p>
        <button type="button" onClick={onDismiss} className="mt-1 text-[12px] text-muted hover:text-ink">
          Close
        </button>
      </div>
    );
  }
  if (offer.phase === "existing") {
    return (
      <div className="px-2 pt-2">
        <p className="text-[12px] text-ink">This branch already has an open pull request.</p>
        <p className="mt-1 truncate text-[12px] text-muted">
          #{offer.number} {offer.title}
        </p>
        <div className="mt-1.5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpen(offer.url)}
            className="rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-on-accent hover:bg-accent-hover"
          >
            View pull request
          </button>
          <button type="button" onClick={onDismiss} className="text-[12px] text-muted hover:text-ink">
            Close
          </button>
        </div>
      </div>
    );
  }

  const sending = offer.phase === "sending";
  const message = offer.phase === "failed" ? offer.message : "";
  return (
    <form
      className="px-2 pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (pullRequestCanSend(offer)) onSubmit();
      }}
    >
      <div className="overflow-hidden rounded-xl border border-line/40 bg-canvas">
        <div className="grid gap-1 px-2 py-2">
          <input
            value={offer.title}
            aria-label="Pull request title"
            placeholder="Title"
            disabled={sending}
            onChange={(event) => onChange({ title: event.target.value })}
            className="w-full bg-transparent px-1 py-1 text-[13px] text-ink outline-none placeholder:text-muted/70 disabled:opacity-60"
          />
          <textarea
            value={offer.body}
            aria-label="Pull request description"
            placeholder="Description"
            rows={4}
            disabled={sending}
            onChange={(event) => onChange({ body: event.target.value })}
            className="w-full resize-none bg-transparent px-1 py-1 text-[13px] leading-5 text-ink outline-none placeholder:text-muted/70 disabled:opacity-60"
          />
          {offer.dirty ? (
            <textarea
              value={offer.commit}
              aria-label="Commit message"
              placeholder="Commit message"
              rows={2}
              disabled={sending}
              onChange={(event) => onChange({ commit: event.target.value })}
              className="w-full resize-none border-t border-line/30 bg-transparent px-1 py-1 text-[13px] leading-5 text-ink outline-none placeholder:text-muted/70 disabled:opacity-60"
            />
          ) : null}
        </div>
        {message ? <p className="px-3 pb-1 text-[12px] text-err">{message}</p> : null}
        <div className="flex items-center gap-2 px-2 pb-2">
          <button type="button" onClick={onDismiss} disabled={sending} className="text-[12px] text-muted hover:text-ink disabled:opacity-40">
            Cancel
          </button>
          <button
            type="submit"
            disabled={sending || !pullRequestCanSend(offer)}
            className="ml-auto rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-on-accent hover:bg-accent-hover disabled:bg-wash disabled:text-muted"
          >
            {pullRequestButtonLabel(offer.dirty, sending)}
          </button>
        </div>
      </div>
    </form>
  );
}
