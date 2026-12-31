import { cn } from "../../lib/cn";
import { leavePrompt, type ServersHold } from "../../lib/server-guard";
import { Symbol } from "../Symbol";
import { Button, Dialog, DialogDescription, DialogFooter, DialogTitle, InHeader } from "../ui";
import { pressable } from "./ServerChrome";

export { InHeader };

/** The way back, in place of the dialog title. The page below carries its own heading. */
export function HeaderBack({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <InHeader at="lead">
      <button
        type="button"
        aria-label={`Back to ${label}`}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "-ml-2 flex h-7 max-w-72 min-w-0 items-center gap-1 rounded-[6px] pr-2 pl-1 text-[14px] font-medium tracking-[-0.011em] text-muted hover:bg-wash hover:text-ink disabled:opacity-40",
          pressable,
        )}
      >
        <Symbol name="chevron.left" className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </button>
    </InHeader>
  );
}

export function LeavePrompt({ hold, onStay, onLeave }: { hold: ServersHold; onStay: () => void; onLeave: () => void }) {
  const prompt = leavePrompt(hold);
  return (
    <Dialog
      label={prompt.title}
      onClose={onStay}
      onBackdrop={(event) => {
        event.preventDefault();
        onStay();
      }}
      width="sm"
    >
      <DialogTitle>{prompt.title}</DialogTitle>
      <DialogDescription>{prompt.text}</DialogDescription>
      <DialogFooter>
        {prompt.leave ? (
          <Button size="sm" variant="danger" onClick={onLeave}>
            {prompt.leave}
          </Button>
        ) : null}
        <Button size="sm" variant="primary" autoFocus onClick={onStay}>
          {prompt.stay}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
