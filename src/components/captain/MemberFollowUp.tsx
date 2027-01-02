import { memo, useLayoutEffect, useRef, useState } from "react";
import type { FollowUp } from "../../lib/captain-member";
import { followUpMessage } from "../../lib/captain-member";
import { captainError } from "../../lib/captain-store";
import { cn } from "../../lib/cn";
import { tip } from "../../lib/tooltip";
import { Symbol } from "../Symbol";
import { controlTransition, focusRing } from "../ui/styles";
import { FeedError } from "./FeedBits";
import { stagger } from "./story/StoryBits";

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
      <div className="member-dock">
        <p className="story-glass m-0 flex items-center gap-2 rounded-[16px] px-3.5 py-2.5 text-[12px] leading-snug text-ink/70">
          <Symbol name="team.message" className="size-3.5 shrink-0 text-warn" />
          Answer {captain}'s question in the chat first.
        </p>
      </div>
    );
  }
  const typed = Boolean(value.trim());
  const ready = typed && !busy;
  const done = Boolean(sent) && !ready;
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
    <div className="member-dock">
      {typed || !shown.length ? null : (
        <div className="member-chips">
          {shown.map((option, i) => (
            <button
              key={option.id}
              type="button"
              style={stagger(i)}
              data-solid={option.id === "retry" ? "" : undefined}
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
              className={cn("channel-pill member-chip inline-flex items-center gap-1.5 leading-4", focusRing)}
            >
              <Symbol name={option.icon} className={cn("size-3 shrink-0", option.id !== "retry" && "text-ink/60")} />
              {option.label}
            </button>
          ))}
        </div>
      )}
      <FeedError text={error} className="story-view px-3" />
      <div className="story-glass member-compose">
        {onDirect && !blocked && typed ? (
          <div className="story-view flex items-center gap-1 px-2 pt-0.5 pb-1 text-[11.5px] text-muted" role="radiogroup" aria-label="Send to">
            <span className="mr-0.5">To</span>
            {[name, captain].map((who, i) => {
              const on = direct === (i === 0);
              return (
                <button
                  key={i}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setRelay(i === 1)}
                  className={cn("h-[22px] max-w-40 min-w-0 cursor-pointer truncate rounded-full px-2.5", on ? "bg-ink/[0.12] font-medium text-ink" : "hover:bg-wash hover:text-ink", controlTransition, focusRing)}
                >
                  {who}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="flex items-end gap-1.5 pl-2.5">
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
            className="block min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-5 text-ink outline-none placeholder:truncate placeholder:text-ink/55"
          />
          <button type="button" aria-label={`Send to ${target}`} disabled={!ready} data-sent={done ? "" : undefined} onClick={() => void send()} className={cn("member-send", focusRing)}>
            <Symbol name={done ? "checkmark" : "arrow.up"} className="size-3.5" weight="semibold" />
          </button>
        </div>
      </div>
    </div>
  );
});
