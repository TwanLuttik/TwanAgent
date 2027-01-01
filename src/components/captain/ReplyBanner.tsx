import { useEffect, useSyncExternalStore } from "react";
import { focusComposer, replyQuote, setReplyQuote, subscribeReplyQuote } from "../../lib/captain-reply";
import { Symbol } from "../Symbol";
import { focusRing } from "../ui/styles";

/** The message the next one replies to, above the composer. */
export function ReplyBanner({ chatId }: { chatId: string }) {
  const quote = useSyncExternalStore(subscribeReplyQuote, () => replyQuote(chatId));
  useEffect(() => {
    if (!quote) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key !== "Escape" || event.defaultPrevented || !target?.matches?.("[data-composer-input]")) return;
      if (target.dataset.composerChat && target.dataset.composerChat !== chatId) return;
      setReplyQuote(chatId, null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [quote, chatId]);
  if (!quote) return null;
  return (
    <div className="channel-enter flex items-center gap-2.5 border-b border-ink/[0.07] py-2 pr-2.5 pl-4">
      <Symbol name="arrow.turn.down.right" className="size-3.5 shrink-0 -scale-x-100 text-muted" />
      <div className="min-w-0 flex-1 border-l-2 border-accent/60 pl-2.5 text-[12px] leading-4">
        <p className="m-0 truncate font-medium text-ink">Replying to {quote.who}</p>
        <p className="m-0 truncate text-muted">{quote.text}</p>
      </div>
      <button
        type="button"
        aria-label="Cancel reply"
        title="Cancel reply (Esc)"
        onClick={() => {
          setReplyQuote(chatId, null);
          focusComposer(chatId);
        }}
        className={`flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted hover:bg-wash hover:text-ink ${focusRing}`}
      >
        <Symbol name="xmark" className="size-3" />
      </button>
    </div>
  );
}
