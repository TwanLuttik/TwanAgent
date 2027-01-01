import { CHILD_STATUS_LABEL, type ChildCardView } from "../../lib/captain-children";
import { cn } from "../../lib/cn";
import { CaptainAvatar } from "../CaptainAvatar";
import { Symbol } from "../Symbol";
import { Spinner } from "../ui/spinner";

type Status = ChildCardView["status"];

export function childLabel(status: Status): string {
  return status === "starting" ? "Starting" : status === "deleted" ? "Deleted" : CHILD_STATUS_LABEL[status];
}

const GLYPH: Partial<Record<Status, { icon: string; tone: string }>> = {
  waiting: { icon: "team.queued", tone: "text-muted" },
  paused: { icon: "team.paused", tone: "text-muted" },
  done: { icon: "team.done", tone: "text-ok" },
  closed: { icon: "team.stopped", tone: "text-muted" },
  deleted: { icon: "team.skipped", tone: "text-muted" },
};

export function ChildGlyph({ status, className = "size-[15px]" }: { status: Status; className?: string }) {
  if (status === "working" || status === "starting") return <Spinner className={cn(className, "text-accent")} />;
  if (status === "needs you") {
    return (
      <span aria-hidden className={cn("flex shrink-0 items-center justify-center", className)}>
        <span className="size-2 rounded-full bg-warn" />
      </span>
    );
  }
  const glyph = GLYPH[status]!;
  return <Symbol name={glyph.icon} className={cn("shrink-0", className, glyph.tone)} />;
}

export function ChildFace({ face, name, className, moving = false }: { face?: { color: string; seed: number }; name: string; className: string; moving?: boolean }) {
  if (face) return <CaptainAvatar still={!moving} color={face.color} seed={face.seed} className={cn("shrink-0 [image-rendering:pixelated]", className)} />;
  return (
    <span aria-hidden className={cn("flex shrink-0 items-center justify-center rounded-full bg-wash-strong text-[11px] leading-none font-semibold text-muted", className)}>
      {name.trim().slice(0, 1).toUpperCase() || "C"}
    </span>
  );
}
