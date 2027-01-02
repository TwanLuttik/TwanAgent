import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { ListSkeleton } from "../../components/Skeleton";
import { Symbol } from "../../components/Symbol";
import { useInnerEscape } from "../../components/ui/dialog";
import { Spinner } from "../../components/ui/spinner";
import { controlTransition } from "../../components/ui/styles";
import { useMobileAccess, useNow } from "../../hooks/useMobileAccess";
import { cn } from "../../lib/cn";
import { accessDetail, countdown, deviceDetail, pairingAddress, serverStatus, type MobileDevice, type MobileOffer, type MobileServer } from "../../lib/mobile-access";
import { AddressHint, JoinPrompt, TailscaleRow } from "./MobileConnect";
import { detailClass, Empty, flatFieldClass, Group, labelClass, Page, Toggle } from "./SettingsChrome";
import { CopyAction, EmptyState, RowAction, Tag, thisComputer, Tile } from "./SettingsList";

const rowClass = "flex min-h-12 items-center gap-3 rounded-[8px] px-3.5 py-2";

export function MobilePane() {
  const { status, error, busy, offer, withdrawn, paired, act, pair, cancel } = useMobileAccess();
  const computer = thisComputer();
  const problem = error || (status?.ready ? status.gateway_error : "");

  return (
    <Page
      title="Mobile"
      text="Follow your captains, reply, approve, and view read-only usage from your phone. Phones reach your captains, the Markdown files their chats mention, and usage totals, never your other chats, files, or terminals."
      action={
        status?.ready && !offer && !status.request ? (
          <Button size="sm" variant="primary" disabled={busy === "pair"} onClick={() => void pair()}>
            Pair a phone
          </Button>
        ) : null
      }
    >
      {problem ? (
        <p role="alert" className="m-0 rounded-[10px] bg-err/10 px-3 py-2 text-[12px] text-err">
          {problem}
        </p>
      ) : null}
      {status == null ? (
        <ListSkeleton label="Loading mobile access" rows={3} />
      ) : !status.ready ? (
        <EmptyState icon="exclamationmark.triangle" title="Your identity couldn't be loaded" text={status.error}>
          <Button size="sm" disabled={Boolean(busy)} onClick={() => void act({ op: "refresh" })}>
            Try again
          </Button>
        </EmptyState>
      ) : (
        <>
          {status.request ? (
            <JoinPrompt key={status.request.id} request={status.request} busy={busy === "answer_pair"} onAnswer={(on) => void act({ op: "answer_pair", id: status.request!.id, on })} />
          ) : offer ? (
            <Pairing offer={offer} address={pairingAddress(status)} withdrawn={withdrawn} busy={busy === "pair"} onRenew={() => void pair()} onCancel={cancel} />
          ) : null}
          {paired ? (
            <p role="status" className="m-0 flex items-center gap-2 rounded-[10px] bg-ok/10 px-3 py-2 text-[12px] text-ok">
              <Symbol name="checkmark.circle.fill" className="size-3.5 shrink-0" />
              {paired} is paired.
            </p>
          ) : null}
          <Group title="Access">
            <Toggle title="Mobile access" text={accessDetail(status, computer)} checked={status.enabled} onChange={(on) => void act({ op: "enable", on })} />
            <TailscaleRow addresses={status.tailscale ?? []} enabled={status.enabled} />
            <Toggle
              title="Allow local network"
              text="Also listen on private Wi-Fi and Ethernet addresses, here and on your servers. Otherwise only Tailscale is used."
              checked={status.lan}
              onChange={(on) => void act({ op: "lan", on })}
            />
          </Group>
          <Group title="Paired devices" note={status.devices.length ? String(status.devices.length) : undefined}>
            {status.devices.length ? (
              status.devices.map((device) => (
                <DeviceRow key={device.id} device={device} busy={busy === "revoke"} onRevoke={() => act({ op: "revoke", id: device.id })} />
              ))
            ) : (
              <Empty>No phones paired yet.</Empty>
            )}
          </Group>
          <Group
            title="Servers"
            action={
              status.servers.length ? (
                <RowAction icon="arrow.clockwise" label="Check servers again" disabled={busy === "refresh"} onClick={() => void act({ op: "refresh" })} />
              ) : undefined
            }
          >
            {status.servers.length ? (
              status.servers.map((server) => (
                <ServerRow
                  key={server.id}
                  server={server}
                  enabled={status.enabled}
                  busy={["release", "claim", "refresh", "takeover", "dismiss"].includes(busy)}
                  onAct={(op) => act(op === "refresh" ? { op } : op === "takeover" ? { op, id: server.id, from: server.detail } : { op, id: server.id })}
                />
              ))
            ) : (
              <Empty>Your servers show up here. Turning on mobile access claims them for your identity.</Empty>
            )}
          </Group>
          <Group title="Identity" text={`Signs for your servers and phones. Its private key never leaves ${computer}.`}>
            <IdentityRow name={status.name} fingerprint={status.fingerprint} onRename={(name) => act({ op: "rename", name })} />
          </Group>
        </>
      )}
    </Page>
  );
}

function Pairing({ offer, address, withdrawn, busy, onRenew, onCancel }: { offer: MobileOffer; address: string; withdrawn: boolean; busy: boolean; onRenew: () => void; onCancel: () => void }) {
  const now = useNow(true);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, true, onCancel);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const dead = withdrawn || now >= offer.expires_at;
  // Four modules of quiet zone, as scanners expect.
  const box = `-4 -4 ${offer.qr_size + 8} ${offer.qr_size + 8}`;

  return (
    <div ref={ref} className="flex flex-wrap items-center gap-5 rounded-[12px] bg-ink/[0.03] p-4">
      <div className="relative size-52 shrink-0 overflow-hidden rounded-[10px] bg-white">
        <svg
          viewBox={box}
          role="img"
          aria-label="Pairing QR code"
          shapeRendering="crispEdges"
          className={cn("size-full transition-opacity", dead && "opacity-10 blur-[3px]")}
        >
          <path d={offer.qr_path} fill="#000" />
        </svg>
        {dead ? <span className="absolute inset-0 flex items-center justify-center text-[13px] font-medium text-black">Code expired</span> : null}
      </div>
      <div className="grid min-w-48 flex-1 gap-3">
        <div>
          <p className="m-0 text-[14px] font-medium text-ink">{dead ? "This code no longer works" : "Scan with your phone"}</p>
          <p className="mt-1 mb-0 text-[12px] leading-relaxed text-muted">
            {dead
              ? "Make a new code to keep pairing."
              : "Open TwanAgent on your phone and scan this code, or paste the link there. It works once. Don't share it."}
          </p>
        </div>
        {dead ? null : (
          <p className="m-0 flex items-center gap-2 text-[12px] text-muted">
            <Spinner className="size-3" />
            <span>
              Waiting for your phone · <span className="text-ink tabular-nums">{countdown(offer.expires_at, now)}</span>
            </span>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {dead ? (
            <Button size="sm" variant="primary" disabled={busy} onClick={onRenew}>
              New code
            </Button>
          ) : (
            <Button size="sm" onClick={() => void navigator.clipboard.writeText(offer.link).then(() => setCopied(true), () => undefined)}>
              <Symbol name={copied ? "checkmark" : "link"} className="size-3.5" />
              {copied ? "Copied" : "Copy link"}
            </Button>
          )}
          <Button size="sm" variant="toolbar" onClick={onCancel}>
            {dead ? "Close" : "Cancel"}
          </Button>
        </div>
        {dead ? null : <AddressHint address={address} />}
      </div>
    </div>
  );
}

function Confirm({ label, busy, onCancel, onConfirm }: { label: string; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  return (
    <div className="flex shrink-0 gap-1.5">
      <Button size="sm" onClick={onCancel}>
        Cancel
      </Button>
      <Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
        {label}
      </Button>
    </div>
  );
}

function DeviceRow({ device, busy, onRevoke }: { device: MobileDevice; busy: boolean; onRevoke: () => Promise<boolean> }) {
  const [asking, setAsking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, asking, () => setAsking(false));
  return (
    <div ref={ref} className={cn(rowClass, "hover:bg-wash", controlTransition)}>
      <Tile icon="settings.mobile" tone={device.online ? "text-ok" : "text-muted"} />
      <div className="min-w-0 flex-1">
        <p className={cn("m-0 truncate", labelClass)}>{device.name}</p>
        <p className={cn("mb-0 truncate", detailClass)}>{asking ? "Disconnects now and has to pair again." : deviceDetail(device)}</p>
      </div>
      {asking ? (
        <Confirm label="Revoke" busy={busy} onCancel={() => setAsking(false)} onConfirm={() => void onRevoke().then(() => setAsking(false))} />
      ) : (
        <Button size="sm" variant="toolbar" className="shrink-0 text-muted! hover:text-err!" aria-label={`Revoke ${device.name}`} onClick={() => setAsking(true)}>
          Revoke
        </Button>
      )}
    </div>
  );
}

function ServerRow({
  server,
  enabled,
  busy,
  onAct,
}: {
  server: MobileServer;
  enabled: boolean;
  busy: boolean;
  onAct: (op: "release" | "claim" | "refresh" | "takeover" | "dismiss") => Promise<boolean>;
}) {
  // Holds what was asked about, so a change of owner cancels the question.
  const [asking, setAsking] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const risky =
    server.state === "owned"
      ? { op: "release" as const, label: "Release", ask: "Your phones lose access and another identity can claim it." }
      : server.state === "other" && enabled && server.detail
        ? { op: "takeover" as const, label: "Take over", ask: `Phones paired with ${server.detail} lose access to this server, and it becomes yours.` }
        : server.state === "leaving"
          ? { op: "dismiss" as const, label: "Stop trying", ask: "Your phones may keep reaching this server, and revocations won't reach it." }
          : null;
  const about = risky ? `${risky.op}:${risky.ask}` : "";
  const confirming = risky !== null && asking === about;
  useInnerEscape(ref, confirming, () => setAsking(null));
  const { tag, tone, detail } = serverStatus(server, enabled, thisComputer());
  const retry = server.state === "unreachable" || (server.state === "leaving" && server.retrying);
  return (
    <div ref={ref} className={cn(rowClass, "hover:bg-wash", controlTransition)}>
      <Tile icon="settings.servers" tone={server.state === "unreachable" || server.state === "leaving" ? "text-err" : undefined} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("truncate", labelClass)}>{server.name}</span>
          <Tag tone={tone}>
            {server.state === "checking" ? <Spinner className="size-2.5" /> : null}
            {tag}
          </Tag>
        </div>
        <p className={cn("mb-0", detailClass)}>{confirming ? risky.ask : detail}</p>
      </div>
      {confirming ? (
        <Confirm label={risky.label} busy={busy} onCancel={() => setAsking(null)} onConfirm={() => void onAct(risky.op).then(() => setAsking(null))} />
      ) : risky ? (
        <div className="flex shrink-0 gap-1">
          {retry ? (
            <Button size="sm" variant="toolbar" disabled={busy} aria-label={`Retry ${server.name}`} onClick={() => void onAct("refresh")}>
              Retry
            </Button>
          ) : null}
          <Button size="sm" variant="toolbar" className="text-muted!" aria-label={`${risky.label} ${server.name}`} onClick={() => setAsking(about)}>
            {risky.op === "dismiss" && !server.retrying ? "Dismiss" : risky.label}
          </Button>
        </div>
      ) : server.state === "released" && enabled ? (
        <Button size="sm" className="shrink-0" disabled={busy} aria-label={`Claim ${server.name}`} onClick={() => void onAct("claim")}>
          Claim
        </Button>
      ) : server.state === "unreachable" ? (
        <Button size="sm" variant="toolbar" className="shrink-0" disabled={busy} aria-label={`Retry ${server.name}`} onClick={() => void onAct("refresh")}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

function IdentityRow({ name, fingerprint, onRename }: { name: string; fingerprint: string; onRename: (name: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useInnerEscape(ref, draft !== null, () => setDraft(null));
  const save = () => {
    const next = draft?.trim();
    if (!next || next === name) setDraft(null);
    else void onRename(next).then((ok) => ok && setDraft(null));
  };
  return (
    <div ref={ref} className={rowClass}>
      <Tile icon="person.circle" />
      {draft !== null ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <input
            aria-label="Identity name"
            autoFocus
            maxLength={60}
            autoComplete="off"
            className={cn(flatFieldClass, "min-w-0 flex-1")}
            value={draft}
            onFocus={(event) => event.target.select()}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button size="sm" onClick={() => setDraft(null)}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" disabled={!draft.trim()}>
            Save
          </Button>
        </form>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <p className={cn("m-0 truncate", labelClass)}>{name}</p>
            <p className={cn("mb-0 truncate font-mono", detailClass)} title="Fingerprint">
              {fingerprint}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <CopyAction text={fingerprint} label="Copy fingerprint" />
            <RowAction icon="pencil" label="Rename identity" onClick={() => setDraft(name)} />
          </div>
        </>
      )}
    </div>
  );
}
