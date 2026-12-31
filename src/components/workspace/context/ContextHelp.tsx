import { useEffect, useState } from "react";
import { cn } from "../../../lib/cn";
import { formatTokenCount } from "../../../lib/context";
import type { ContextPanelModel } from "../../../lib/context-panel";
import { Symbol } from "../../Symbol";
import { Button } from "../../ui";
import { Chevron, pressable, surface } from "./bits";

function download(json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "context.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function summarizeNote(panel: ContextPanelModel): string {
  const base = "To make room, the agent replaces older messages with a short summary. Recent messages stay as they are.";
  if (panel.compactAt <= 0) return base;
  const at = `For this model that starts around ${formatTokenCount(panel.compactAt)} tokens`;
  return panel.compactForPrice
    ? `${base} ${at}, because longer context costs more per token.`
    : `${base} ${at}, leaving room for the reply.`;
}

export function ContextHelp({ panel }: { panel: ContextPanelModel }) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");

  useEffect(() => {
    if (copied === "idle") return;
    const timer = window.setTimeout(() => setCopied("idle"), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const json = () => JSON.stringify(panel, null, 2);
  const topics: [string, string][] = [
    ["Context window", "Everything the model can keep in mind at once: its instructions, your messages, and whatever it read or ran along the way."],
    ["Tokens", "The small pieces of text a model reads. One token is about three quarters of an English word."],
    ["Summarizing", summarizeNote(panel)],
    [
      "Estimates",
      panel.measured
        ? "The total comes from the model provider. The split between types is estimated and adjusted to match that total."
        : "These numbers are estimates. They become exact after the model replies.",
    ],
  ];

  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(pressable, "-mx-1.5 flex items-center gap-1.5 rounded-[6px] px-2 py-1 text-muted hover:bg-wash hover:text-ink")}
      >
        <Symbol name="info.circle" className="size-3.5" />
        <span className="text-[12px]">How context works</span>
        <Chevron open={open} />
      </button>
      {open ? (
        <div className={cn(surface, "mt-2 px-4 py-3.5")}>
          <dl className="flex flex-col gap-3">
            {topics.map(([term, text]) => (
              <div key={term}>
                <dt className="text-[12px] font-medium text-ink">{term}</dt>
                <dd className="mt-0.5 text-[12px] leading-[18px] text-muted">{text}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-4 border-t border-ink/[0.06] pt-3">
            <p className="mb-2 text-[12px] font-medium text-ink" title={panel.scaleNote ?? undefined}>
              Raw data
            </p>
            <div className="flex flex-wrap gap-1.5 text-[12px]">
              <Button size="sm" aria-pressed={raw} onClick={() => setRaw((value) => !value)}>
                {raw ? "Hide JSON" : "View JSON"}
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  navigator.clipboard.writeText(json()).then(
                    () => setCopied("done"),
                    () => setCopied("failed"),
                  );
                }}
              >
                {copied === "done" ? "Copied" : copied === "failed" ? "Couldn't copy" : "Copy"}
              </Button>
              <Button size="sm" onClick={() => download(json())}>
                Download
              </Button>
            </div>
            {raw ? (
              <pre className="mt-3 max-h-80 overflow-auto rounded-[8px] bg-ink/[0.04] p-3 font-mono text-[11px] leading-4 text-muted select-text">
                {json()}
              </pre>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
