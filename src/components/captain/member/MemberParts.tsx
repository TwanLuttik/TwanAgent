import type { ReactNode } from "react";
import { useCopied } from "../../../hooks/useMemberPage";
import { cn } from "../../../lib/cn";
import { tip } from "../../../lib/tooltip";
import { Symbol } from "../../Symbol";
import { focusRing } from "../../ui/styles";

export const PAGE_TEXT = "member-text text-ink/85";

/** A section title with a hairline running to its controls. */
export function Section({ title, count, lead, children }: { title: string; count?: ReactNode; lead?: ReactNode; children?: ReactNode }) {
  return (
    <div className="member-section">
      {lead}
      <h3 title={title}>{title}</h3>
      {count !== undefined && count !== "" ? <span className="shrink-0 font-normal text-muted tabular-nums">{count}</span> : null}
      {children ? <span className="member-aside">{children}</span> : null}
    </div>
  );
}

export function SmallIcon({ icon, label, onClick, pressed, className }: { icon: string; label: string; onClick: () => void; pressed?: boolean; className?: string }) {
  return (
    <button type="button" aria-label={label} aria-pressed={pressed} onClick={onClick} className={cn("member-icon", focusRing, className)} {...tip(label, { side: "left" })}>
      <Symbol name={icon} className="size-3" />
    </button>
  );
}

export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, copy] = useCopied(text);
  return <SmallIcon icon={copied ? "checkmark" : "doc.on.doc"} label={copied ? "Copied" : label} onClick={copy} className={cn(copied && "text-ok!", className)} />;
}

export function Dot() {
  return <span aria-hidden className="text-muted/50">·</span>;
}
