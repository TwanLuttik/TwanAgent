import { memo, useLayoutEffect, useRef, useState } from "react";
import type { FollowUp } from "../../lib/captain-member";
import { followUpMessage } from "../../lib/captain-member";
import { captainError } from "../../lib/captain-store";
import { cn } from "../../lib/cn";
import { tip } from "../../lib/tooltip";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";

/** Unsent text per member, kept while stepping between members. */
const drafts = new Map<string, string>();

/** A message to one member, or to the captain about them. */
export const MemberFollowUp = memo(function MemberFollowUp({
  id,
  name,
  captain,
  options,
  blocked,
  working = false,
  onSend,
  onDirect,
}: {
  id: string;
  name: string;
  captain: string;
  options: FollowUp[];
  /** The captain waits on an answer, and this text would become that answer. */
  blocked: boolean;
  working?: boolean;
  onSend: (text: string) => void;
  /** Set when the member takes messages itself. */
  onDirect?: (text: string) => Promise<void>;
}) {
  const [value, setValue] = useState(() => drafts.get(id) ?? "");
  const [sent, setSent] = useState("");
  const [relay, setRelay] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const direct = Boolean(onDirect) && (!relay || blocked);
  const target = direct ? name : captain;
  const area = useRef<HTMLTextAreaElement>(null);
  const write = (next: string) => {
    setValue(next);
    setSent("");
    setError("");
    if (next) drafts.set(id, next);
    else drafts.delete(id);
  };
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [value, blocked]);

  if (blocked && !onDirect) {
    return (
      <p className="m-0 shrink-0 border-t border-ink/[0.07] px-4 py-3 text-[12px] leading-snug text-muted">
        Answer {captain}'s question in the chat first.
      </p>
    );
  }
  const ready = Boolean(value.trim()) && !busy;
  const shown = blocked ? options.filter((option) => option.direct) : options;
  const send = async () => {
    if (!ready) return;
    if (direct && onDirect) {
      setBusy(true);
      setError("");
      try {
        await onDirect(value.trim());
      } catch (e) {
        setError(captainError(e));
        return;
      } finally {
        setBusy(false);
      }
    } else onSend(followUpMessage(name, value));
    write("");
    setRelay(false);
    setSent(target);
  };
  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-ink/[0.07] px-3 pt-2.5 pb-3">
      {value.trim() || !shown.length ? null : (
        <div className="flex flex-wrap gap-1.5">
          {shown.map((option) => (
            <button
              key={option.id}
              type="button"
              {...tip(option.draft.trim())}
              onClick={() => {
                write(option.draft);
                setRelay(!option.direct);
                requestAnimationFrame(() => {
                  const el = area.current;
                  if (!el) return;
                  el.focus();
                  el.setSelectionRange(el.value.length, el.value.length);
                });
              }}
              className={cn(
                "flex h-6 cursor-pointer items-center gap-1.5 rounded-full bg-ink/[0.06] px-2.5 text-[12px] text-ink/80 hover:bg-ink/[0.11] hover:text-ink",
                controlTransition,
                focusRing,
              )}
            >
              <Symbol name={option.icon} className="size-3 text-muted" />
              {option.label}
            </button>
          ))}
        </div>
      )}
      {onDirect && !blocked && value.trim() ? (
        <div className="flex items-center gap-1 px-1 text-[12px] text-muted" role="radiogroup" aria-label="Send to">
          <span className="mr-1">To</span>
          {[name, captain].map((who, i) => (
            <button
              key={i}
              type="button"
              role="radio"
              aria-checked={direct === (i === 0)}
              onClick={() => setRelay(i === 1)}
              className={cn("h-6 max-w-40 cursor-pointer truncate rounded-full px-2.5", direct === (i === 0) ? "bg-ink/[0.12] font-medium text-ink" : "hover:bg-wash hover:text-ink", focusRing)}
            >
              {who}
            </button>
          ))}
        </div>
      ) : null}
      {error ? <p role="alert" className="m-0 px-1 text-[12px] text-err">{error}</p> : null}
      <div className="flex items-end gap-1.5 rounded-[12px] bg-ink/[0.05] py-1 pr-1 pl-3 transition-shadow focus-within:ring-2 focus-within:ring-accent/30">
        <textarea
          ref={area}
          rows={1}
          value={value}
          aria-label={direct ? `Message ${name}` : `Message ${captain} about ${name}`}
          placeholder={sent ? `Sent to ${sent}` : direct ? (working ? `Tell ${name} what to change…` : `Message ${name}…`) : `Ask ${captain} about this…`}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            } else if (event.key === "Escape") {
              event.stopPropagation();
              event.currentTarget.blur();
            }
          }}
          className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-ink outline-none placeholder:text-muted"
        />
        <button
          type="button"
          aria-label={`Send to ${target}`}
          disabled={!ready}
          onClick={() => void send()}
          className={cn(
            "flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full disabled:cursor-default",
            ready ? "bg-ink text-canvas hover:opacity-85" : "text-muted/60",
            controlTransition,
            focusRing,
          )}
        >
          <Symbol name={sent && !ready ? "checkmark" : "arrow.up"} className={cn("size-3.5", sent && !ready && "text-ok")} weight="semibold" />
        </button>
      </div>
    </div>
  );
});
