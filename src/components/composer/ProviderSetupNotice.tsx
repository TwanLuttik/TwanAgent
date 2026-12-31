import { Symbol } from "../Symbol";
import { Button } from "../ui/button";

/** Why the selected model cannot send, and the way to fix it. */
export function ProviderSetupNotice({ text, action, onAction }: { text: string; action: string; onAction: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ink/[0.07] px-4 py-2.5">
      <Symbol name="key" className="size-3.5 shrink-0 text-muted" />
      <p className="m-0 min-w-48 flex-1 text-[12px] leading-snug text-ink/80">{text}</p>
      <Button size="sm" variant="primary" className="shrink-0" onClick={onAction}>
        {action}
      </Button>
    </div>
  );
}
