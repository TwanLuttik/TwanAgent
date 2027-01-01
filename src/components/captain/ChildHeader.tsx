import type { ReactNode } from "react";
import { useChildParent } from "../../hooks/useChildCaptain";
import { Symbol } from "../Symbol";
import { focusRing } from "../ui/styles";
import { ChildFace } from "./ChildBits";

const PILL = `channel-header pointer-events-auto flex h-8 min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium text-ink/80 transition-colors hover:text-ink disabled:cursor-default disabled:opacity-60 ${focusRing}`;

/** Sits in the header's own row, so it stays clear of the header, the docks, and the progress widget. */
export function ChildHeader({ chatId, children }: { chatId: string; children: ReactNode }) {
  const { parent, back, closed, toggle } = useChildParent(chatId);
  return (
    <div className="@container/head flex w-full min-w-0 items-center justify-center gap-1.5">
      {parent && back ? (
        <button type="button" title={`Back to ${parent.name}`} aria-label={`Back to ${parent.name}`} onClick={back} className={`${PILL} max-w-[11rem]`}>
          <Symbol name="chevron.left" className="size-2.5 shrink-0" />
          <ChildFace face={parent} name={parent.name} className="size-[18px]" />
          <span className="truncate pr-0.5 @max-[15rem]/head:hidden">{parent.name}</span>
        </button>
      ) : null}
      {children}
      {closed && toggle.allowed ? (
        <button type="button" title={toggle.error || "Reopen this child captain"} aria-label="Reopen" disabled={toggle.busy} onClick={() => void toggle.reopen()} className={`${PILL} shrink-0 @max-[20rem]/head:hidden`}>
          <Symbol name="arrow.clockwise" className={`size-3 shrink-0 ${toggle.error ? "text-err" : ""}`} />
          Reopen
        </button>
      ) : null}
    </div>
  );
}
