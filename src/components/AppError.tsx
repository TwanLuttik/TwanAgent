import { useState } from "react";
import { Button } from "./Button";
import { dialogPanelClass } from "./ui/styles";

/**
 * Shown when React throws while a screen is painting.
 * The conversation itself keeps running in the app process. Reloading only
 * replaces this window, then the open chat rejoins that turn.
 */
export function AppError({ error, onReload }: { error: string; onReload: () => void }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = error.trim() || "Unknown error";

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setOpen(true);
      setCopied(false);
    }
  }

  return (
    <div className="flex h-full items-center justify-center bg-sidebar px-6 text-ink">
      <div className={`w-full px-4 py-4 ${open ? "max-w-lg" : "max-w-sm"} ${dialogPanelClass}`}>
        <p className="text-[15px] font-medium">Something went wrong in the app</p>
        <p className="mt-1.5 text-[13px] leading-5 text-muted">
          A running conversation keeps going. Reload to open it again.
        </p>
        {open ? (
          <pre className="mt-3 max-h-64 overflow-auto rounded-[8px] bg-black/30 p-2.5 text-[11px] leading-4 break-words whitespace-pre-wrap text-muted">
            {text}
          </pre>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" onClick={onReload}>
            Reload
          </Button>
          <Button variant="default" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy error"}
          </Button>
          <Button variant="ghost" onClick={() => setOpen((shown) => !shown)}>
            {open ? "Hide error" : "Show error"}
          </Button>
        </div>
      </div>
    </div>
  );
}
