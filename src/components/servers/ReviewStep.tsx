import { useState } from "react";
import type { ServerSetup, SetupWork } from "../../hooks/useServerSetup";
import { cn } from "../../lib/cn";
import { evidenceText, hasProgram, hostLabel, loginLabel, machineKind, osLabel, presenceView, reviewOf, shortIdentity, versionText } from "../../lib/server-add";
import type { AgentServer, ServerInspection, ServerLogin } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { Button, Field, Input } from "../ui";
import { SetupError, StepFooter } from "./ConnectSteps";
import { Card, CopyBar, Line, newerVersion, Notice, PROVIDERS, surface, Tag, ThisComputer, thisComputer, Tile, type CopyProgress } from "./ServerChrome";

const presenceIcon = {
  running: "checkmark.circle.fill",
  stopped: "power",
  broken: "exclamationmark.triangle.fill",
  elsewhere: "exclamationmark.triangle.fill",
  leftover: "archivebox",
  missing: "arrow.down.to.line",
} as const;

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function Move({ from, to }: { from: string; to: string }) {
  return (
    <span className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
      <span className="rounded-[5px] bg-ink/[0.07] px-1.5 py-0.5 text-ink/60 line-through">{from}</span>
      <Symbol name="chevron.right" className="size-3 text-muted" />
      <span className="rounded-[5px] bg-ink/[0.1] px-1.5 py-0.5 text-ink">{to}</span>
    </span>
  );
}

function Busy({ on, idle, busy }: { on: boolean; idle: string; busy: string }) {
  return <>{on ? busy : idle}</>;
}

export function ReviewStep({
  setup,
  found,
  login,
  work,
  moving,
  copy,
}: {
  setup: ServerSetup;
  found: ServerInspection;
  login: ServerLogin;
  work: SetupWork;
  moving: AgentServer | null;
  copy: CopyProgress | null;
}) {
  const review = reviewOf(found, moving);
  const [separate, setSeparate] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [update, setUpdate] = useState(false);
  const busy = work.kind !== "idle";
  const installed = hasProgram(found);
  const presence = presenceView(found);
  const next = installed ? newerVersion(found.status) : "";
  const adding = review.kind === "new" || (review.kind === "moved" && separate);
  const blocked = !installed && Boolean(found.install_blocker);
  const providers = PROVIDERS.filter((row) => found.providers.includes(row.id)).map((row) => row.label);
  const kind = machineKind(login.host);
  const sameSpot = review.kind === "move" && hostLabel(review.server).toLowerCase() === hostLabel(login).toLowerCase();
  const change = (server: AgentServer) =>
    server.user === login.user ? <Move from={hostLabel(server)} to={hostLabel(login)} /> : <Move from={loginLabel(server)} to={loginLabel(login)} />;

  const addButton = (
    <Button variant="primary" disabled={busy || blocked} onClick={() => void setup.add(!installed || update)}>
      <Busy
        on={work.kind === "adding"}
        busy={installed && !update ? "Connecting…" : "Installing…"}
        idle={installed ? (update ? "Update and add" : "Add server") : found.presence === "broken" ? "Reinstall and add" : "Install and add"}
      />
    </Button>
  );
  const moveButton = (server: AgentServer, label: string, risky = false) => (
    <Button variant={risky ? "danger" : "primary"} disabled={busy || (risky && !confirmed)} onClick={() => void setup.move(server, risky)}>
      <Busy on={work.kind === "moving"} idle={label} busy="Saving…" />
    </Button>
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      {review.kind === "moved" && !separate ? (
        <Notice tone="accent" icon="link" title={`This is ${review.server.name}, which you already added`}>
          {evidenceText(found.known?.evidence ?? null)}{" "}
          {review.savedOnline
            ? `The saved address still answers too. This may be a second route to the same machine.`
            : `${hostLabel(review.server)} no longer answers, so its address has probably changed.`}
          {change(review.server)}
          <span className="mt-1.5 block">Updating the address keeps its projects, chats, and usage.</span>
        </Notice>
      ) : null}
      {review.kind === "saved" ? (
        <Notice tone="accent" icon="link" title={`Already added as ${review.server.name}`}>
          {evidenceText(found.known?.evidence ?? null)}
        </Notice>
      ) : null}
      {review.kind === "taken" ? (
        <Notice tone="warn" title={`${hostLabel(login)} is saved as ${review.server.name}`}>
          {moving
            ? `Two servers cannot share an address. Remove ${review.server.name} or change its address first.`
            : `The machine answering here could not be confirmed as ${review.server.name}. Another machine may have taken over its address, or its pairing was reset.`}
        </Notice>
      ) : null}
      {review.kind === "move" ? (
        review.verdict === "same" ? (
          <Notice tone="ok" title={`Confirmed: this is ${review.server.name}`}>
            {evidenceText(found.check?.evidence ?? null)}
            {found.check && !found.check.paired ? ` ${ThisComputer()} will be paired again.` : ""}
            {sameSpot && review.server.user === login.user ? null : change(review.server)}
          </Notice>
        ) : !review.confirm ? null : (
          <Notice
            tone="warn"
            title={review.verdict === "different" ? `This looks like a different server than ${review.server.name}` : `Could not confirm this is ${review.server.name}`}
          >
            {found.known ? `It matches ${found.known.server.name} instead. ` : ""}
            {review.verdict === "different"
              ? "Its server ID or pairing does not match what was saved. "
              : "There is no saved identity to compare it with. "}
            Projects linked to {review.server.name} will open from this machine.
            {sameSpot && review.server.user === login.user ? null : change(review.server)}
          </Notice>
        )
      ) : null}

      <Card>
        <div className="flex items-center gap-3 px-3.5 py-3.5">
          <Tile icon={kind.icon} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">{found.hostname || login.host}</div>
            <div className="truncate font-mono text-[12px] text-muted">{loginLabel(login)}</div>
          </div>
          <Tag tone="ok">
            <Symbol name="checkmark" className="size-3" />
            Connected
          </Tag>
        </div>
        <div className="flex items-start gap-3 px-3.5 py-3">
          <Tile icon={presenceIcon[found.presence]} tone={presence.tone} />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] leading-5 font-medium text-ink">{presence.title}</div>
            <div className="text-[12px] leading-relaxed text-muted">{presence.text}</div>
          </div>
        </div>
        <div>
          {found.os ? <Line label="System">{osLabel(found.os, found.arch)}</Line> : null}
          {found.identity ? (
            <Line label="Server ID" mono>
              <span title={found.identity}>{shortIdentity(found.identity)}</span>
            </Line>
          ) : null}
          {found.presence !== "missing" ? (
            <Line label="Pairing">{found.clients ? plural(found.clients, "paired computer") : <span className="text-muted">None yet</span>}</Line>
          ) : null}
          {found.projects ? <Line label="Projects">{plural(found.projects, "project")}</Line> : null}
          {providers.length ? <Line label="Provider keys">{providers.join(", ")}</Line> : null}
          {adding && !installed && found.installable ? <Line label="Will install">TwanAgent {versionText(found.installable)}</Line> : null}
        </div>
      </Card>

      {adding ? (
        <>
          {blocked ? (
            <Notice tone="warn" title="TwanAgent cannot be installed here">
              {found.install_blocker.charAt(0).toUpperCase() + found.install_blocker.slice(1)}
            </Notice>
          ) : (
            <Field label="Name" hint={`How this server appears on ${thisComputer()}.`}>
              <Input className="font-normal" value={setup.name} maxLength={80} disabled={busy} placeholder={login.host} onChange={(event) => setup.setName(event.target.value)} />
            </Field>
          )}
          {next ? <Check checked={update} disabled={busy} onChange={setUpdate} label={`Update to ${next} first`} /> : null}
        </>
      ) : null}

      {review.kind === "move" && review.confirm ? (
        <Check checked={confirmed} disabled={busy} onChange={setConfirmed} label={`Use this machine for ${review.server.name} anyway`} />
      ) : null}
      {review.kind === "taken" && !moving ? (
        <Check checked={confirmed} disabled={busy} onChange={setConfirmed} label={`Use this machine for ${review.server.name} anyway`} />
      ) : null}

      {work.kind === "adding" && work.install ? (
        <div className={cn(surface, "px-3.5 py-3")}>
          <CopyBar progress={copy} waiting="Pairing with the machine" />
        </div>
      ) : null}
      <SetupError error={setup.error} />

      <StepFooter>
        <Button className="mr-auto" disabled={busy} onClick={separate ? () => setSeparate(false) : setup.back}>
          Back
        </Button>
        {adding ? addButton : null}
        {review.kind === "moved" && !separate ? (
          <>
            <Button disabled={busy} onClick={() => setSeparate(true)}>
              Add separately
            </Button>
            {moveButton(review.server, "Update address")}
          </>
        ) : null}
        {review.kind === "saved" ? (
          <>
            <Button disabled={busy} onClick={() => void setup.move(review.server, false)}>
              <Busy on={work.kind === "moving"} idle="Save login again" busy="Saving…" />
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => setup.open(review.server)}>
              Open server
            </Button>
          </>
        ) : null}
        {review.kind === "taken" ? (
          <>
            {moving ? null : moveButton(review.server, "Use anyway", true)}
            <Button variant="primary" disabled={busy} onClick={() => setup.open(review.server)}>
              Open {review.server.name}
            </Button>
          </>
        ) : null}
        {review.kind === "move" ? moveButton(review.server, review.confirm ? "Use anyway" : sameSpot ? "Save login" : "Change address", review.confirm) : null}
      </StepFooter>
    </div>
  );
}

function Check({ checked, disabled, onChange, label }: { checked: boolean; disabled: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 px-0.5 text-[13px] text-ink">
      <input type="checkbox" className="size-3.5 accent-accent" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}
