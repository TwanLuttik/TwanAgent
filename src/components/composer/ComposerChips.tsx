import { useRef, useState } from "react";
import type { Effort } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { chipStateClass, composerChipClass } from "../ui/styles";
import { PopChoice, PopMenu } from "./PopMenu";

export function ChipSelect({
  label,
  title,
  items,
  value,
  onChange,
}: {
  label: string;
  title: string;
  items: Effort[];
  value: string;
  onChange: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const wide = items.some((item) => item.detail);

  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        title={title}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className={`${composerChipClass} ${chipStateClass(open)}`}
      >
        <Symbol name={chipButtonIcon(title, value)} className="size-3 opacity-80" />
        <span className="max-w-[132px] truncate">{label}</span>
      </button>
      <PopMenu open={open} anchor={button} label={title} width={wide ? 280 : 200} onClose={() => setOpen(false)}>
        {items.map((item) => (
          <PopChoice
            key={item.id}
            label={item.label}
            detail={item.detail}
            icon={chipIcon(title, item.id)}
            selected={item.id === value}
            onPick={() => {
              onChange(item.id);
              setOpen(false);
            }}
          />
        ))}
      </PopMenu>
    </div>
  );
}

export function PlanToggle({
  mode,
  busy,
  onToggle,
}: {
  mode: "off" | "pending" | "on";
  busy: boolean;
  onToggle: () => void;
}) {
  const on = mode !== "off";
  const title =
    mode === "on"
      ? busy
        ? "Plan mode is on. Click to leave it after this turn."
        : "Plan mode is on. Click to turn it off."
      : mode === "pending"
        ? "The next message will be planned. Click to cancel."
        : "Plan the next message before Grok edits anything.";
  return (
    <button
      type="button"
      aria-pressed={on}
      title={title}
      onClick={onToggle}
      className={`${composerChipClass} ${on ? "bg-accent/15 text-accent hover:bg-accent/25" : chipStateClass(false)}`}
    >
      <Symbol name="doc.fill" className={`size-3 ${on ? "" : "opacity-80"}`} />
      <span>Plan</span>
    </button>
  );
}

function chipButtonIcon(title: string, id: string): string {
  if (title === "Speed") return "speedometer";
  if (title === "Thinking") return "brain";
  if (title === "Context size") return "text.lines";
  return chipIcon(title, id) ?? "text.lines";
}

function chipIcon(title: string, id: string): string | undefined {
  if (title === "Thinking") return effortIcon(id);
  if (title === "Permissions") return permissionIcon(id);
  return undefined;
}

function effortIcon(id: string): string {
  if (id === "low") return "leaf";
  if (id === "medium") return "gauge.medium";
  if (id === "high" || id === "xhigh") return "bolt";
  if (id === "max") return "sparkles";
  return "brain";
}

function permissionIcon(id: string): string | undefined {
  if (id === "approve-all") return "bolt";
  if (id === "read-only") return "eye";
  return "lock";
}
