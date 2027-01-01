import { useEffect, useState, type MouseEvent } from "react";
import { useListeningPorts } from "../hooks/useListeningPorts";
import { clearCommandRun } from "../lib/command-run";
import { stopListeningPort, type ListeningPort } from "../lib/tauri";
import { Symbol } from "./Symbol";
import { Popup, type PopupRect } from "./ui/popup";
import { Button } from "./ui/button";
import { pageUrl } from "../lib/browser";
import { useMainSlice } from "../views/main/context";

/** Where the control sits. Both stay in layout, so neither covers the sidebar footer. */
export function PortsPill({ variant = "row" }: { variant?: "row" | "rail" }) {
  const { ports, refresh } = useListeningPorts();
  const { openInBrowser } = useMainSlice([], ["openInBrowser"]);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<PopupRect | null>(null);
  const [busyPid, setBusyPid] = useState<number | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (ports.length === 0) setOpen(false);
  }, [ports.length]);

  if (ports.length === 0) return null;

  const count = ports.length === 1 ? "1 port" : `${ports.length} ports`;

  async function stop(row: ListeningPort) {
    setBusyPid(row.pid);
    setError("");
    try {
      await stopListeningPort(row.pid);
      // The process is gone. Close the conversation terminal that was showing it.
      if (row.command_id) clearCommandRun(row.command_id);
      await refresh();
    } catch (err) {
      setError(stopError(err));
    } finally {
      setBusyPid(null);
    }
  }

  function toggle(event: MouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    setOpen((current) => !current);
  }

  const buttonClass =
    variant === "rail"
      ? "relative flex size-9 cursor-pointer items-center justify-center rounded-[11px] text-muted hover:bg-wash hover:text-ink"
      : "flex h-7 w-full items-center gap-2 rounded-[6px] px-2 text-left text-[13px] text-ink/90 hover:bg-wash hover:text-ink";

  return (
    <div onMouseDown={(event) => event.stopPropagation()}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${count} listening`}
        title={count}
        onClick={toggle}
        className={buttonClass}
      >
        <span
          className={`size-1.5 shrink-0 rounded-full bg-ok ${variant === "rail" ? "absolute top-2 right-1.5 ring-2 ring-sidebar" : ""}`}
          aria-hidden
        />
        {variant === "rail" ? (
          <Symbol name="terminal" className="size-[17px]" />
        ) : (
          <span className="min-w-0 flex-1 truncate">{count}</span>
        )}
      </button>
      {open && anchor ? (
        <Popup
          point={{ x: anchor.left, y: anchor.top }}
          anchor={anchor}
          label="Listening ports"
          width={340}
          onClose={() => setOpen(false)}
        >
          <div className="flex items-center gap-2 border-b border-line/50 px-2.5 py-1.5">
            <span className="min-w-0 flex-1 text-[12px] font-medium text-ink">Ports</span>
            <span className="text-[11px] text-muted">{count}</span>
          </div>
          <ul className="max-h-64 overflow-y-auto py-1">
            {ports.map((row) => (
              <li key={`${row.pid}:${row.port}`} className="flex items-center gap-2 px-2.5 py-1">
                <span className="w-12 shrink-0 font-mono text-[12px] tabular-nums text-ink">{row.port}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12px] text-ink">{row.name || "process"}</span>
                  {row.label ? <span className="block truncate text-[11px] text-muted">{row.label}</span> : null}
                </span>
                {pageUrl(`http://localhost:${row.port}`) ? (
                  <Button
                    variant="toolbar"
                    size="sm"
                    title={`Open localhost:${row.port} in the browser`}
                    onClick={() => {
                      setOpen(false);
                      openInBrowser(`http://localhost:${row.port}`);
                    }}
                  >
                    Open
                  </Button>
                ) : null}
                <Button
                  variant="toolbar-danger"
                  size="sm"
                  disabled={busyPid === row.pid}
                  onClick={() => void stop(row)}
                >
                  Stop
                </Button>
              </li>
            ))}
          </ul>
          {error ? <p className="border-t border-line/50 px-2.5 py-1.5 text-[11px] text-err">{error}</p> : null}
        </Popup>
      ) : null}
    </div>
  );
}

function stopError(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message.trim()) return err.message;
  return "Could not stop that process";
}
