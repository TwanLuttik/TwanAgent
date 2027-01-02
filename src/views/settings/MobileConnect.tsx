import { useRef } from "react";
import { Button } from "../../components/Button";
import { useInnerEscape } from "../../components/ui/dialog";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/cn";
import { countdown, platformLabel, spacedCode, type MobileRequest } from "../../lib/mobile-access";
import { useNow } from "../../hooks/useMobileAccess";
import { detailClass, labelClass } from "./SettingsChrome";
import { CopyAction, thisComputer, Tile } from "./SettingsList";

const rowClass = "flex min-h-12 items-center gap-3 rounded-[8px] px-3.5 py-2";

/** This computer's Tailscale address, ready to copy. */
export function TailscaleRow({ addresses, enabled }: { addresses: string[]; enabled: boolean }) {
  const [main, ...rest] = addresses;
  return (
    <div className={rowClass}>
      <Tile icon="globe" tone={main ? "text-accent" : "text-muted"} />
      <div className="min-w-0 flex-1">
        <p className={cn("m-0", labelClass)}>Tailscale address</p>
        {main ? (
          <p className={cn("mb-0 break-all", detailClass)}>
            <span className="font-mono text-ink select-text">{main}</span>
            {rest.length ? <span className="font-mono"> · {rest.join(", ")}</span> : null}
            {enabled ? null : " · Reachable once mobile access is on"}
          </p>
        ) : (
          <p className={cn("mb-0", detailClass)}>Tailscale isn't connected on {thisComputer()}. Connect it to reach your captains from anywhere.</p>
        )}
      </div>
      {main ? <CopyAction text={main} label="Copy Tailscale address" className="opacity-100!" /> : null}
    </div>
  );
}

/** The alternative to scanning, inside the pairing panel. */
export function AddressHint({ address }: { address: string }) {
  if (!address) return null;
  return (
    <div className="flex items-center gap-2 border-t border-ink/[0.06] pt-2.5">
      <p className="m-0 min-w-0 flex-1 text-[12px] leading-relaxed text-muted">
        Or choose <span className="text-ink">Connect with address</span> on your phone and enter <span className="font-mono break-all text-ink select-text">{address}</span>
      </p>
      <CopyAction text={address} label="Copy address" className="opacity-100!" />
    </div>
  );
}

/** Approve or decline a phone that connected by address. */
export function JoinPrompt({ request, busy, onAnswer }: { request: MobileRequest; busy: boolean; onAnswer: (allow: boolean) => void }) {
  const now = useNow(true);
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, true, () => onAnswer(false));
  const approved = request.phase === "approved";
  const from = [platformLabel(request.platform), request.from].filter(Boolean).join(" · ");
  return (
    <div ref={ref} role="group" aria-label={`Pairing request from ${request.name}`} className="grid gap-3 rounded-[12px] bg-ink/[0.03] p-4">
      <div className="flex items-center gap-3">
        <Tile icon="settings.mobile" tone="text-accent" />
        <div className="min-w-0 flex-1">
          <p className="m-0 text-[14px] font-medium break-words text-ink">{request.name} wants to connect</p>
          <p className={cn("mb-0 break-all", detailClass)}>{from}</p>
        </div>
        <span className="shrink-0 text-[12px] text-muted tabular-nums">{countdown(request.expires_at, now)}</span>
      </div>
      <p aria-label={`Code ${request.code.split("").join(" ")}`} className="m-0 rounded-[10px] bg-ink/[0.04] py-4 text-center font-mono text-[30px] leading-none font-semibold tracking-[0.12em] text-ink">
        {spacedCode(request.code)}
      </p>
      {approved ? (
        <div className="flex items-center gap-2">
          <p role="status" className="m-0 flex flex-1 items-center gap-2 text-[12px] text-muted">
            <Spinner className="size-3" />
            Approved. Confirm on your phone to finish.
          </p>
          <Button size="sm" variant="toolbar" disabled={busy} onClick={() => onAnswer(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p className="m-0 min-w-48 flex-1 text-[12px] leading-relaxed text-muted">
            Approve only if your phone shows this same code. It will be able to see and control your captains, read Markdown files their chats mention, and view your usage.
          </p>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" disabled={busy} onClick={() => onAnswer(false)}>
              Decline
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => onAnswer(true)}>
              Approve
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
