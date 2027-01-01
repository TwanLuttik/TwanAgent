import { useEffect, useState, type ReactNode } from "react";
import type { ServerSetup } from "../../hooks/useServerSetup";
import { cn } from "../../lib/cn";
import { scannedAgo } from "../../lib/machine-scan";
import { foundMachines, groupMachines, hostLabel, loginLabel, machineKind, type FoundMachine, type MachineGroup } from "../../lib/server-add";
import type { AgentServer } from "../../lib/tauri";
import { GridLoader } from "../GridLoader";
import { Symbol } from "../Symbol";
import { Button, Field, IconButton, Input } from "../ui";
import { Card, Notice, pressable, rowPress, Section, surface, Tag, thisComputer, Tile } from "./ServerChrome";

export function Stepper({ steps, at }: { steps: string[]; at: number }) {
  return (
    <ol className="m-0 flex list-none items-center gap-2 p-0" aria-label="Progress">
      {steps.map((step, index) => (
        <li key={step} aria-current={index === at ? "step" : undefined} className="flex items-center gap-2">
          {index > 0 ? <span aria-hidden className={cn("h-px w-5", index <= at ? "bg-ink/30" : "bg-ink/10")} /> : null}
          <span
            className={cn(
              "flex size-[18px] items-center justify-center rounded-full text-[10px] font-semibold tabular-nums",
              index < at ? "bg-ok/15 text-ok" : index === at ? "bg-ink text-canvas" : "bg-ink/[0.07] text-muted",
            )}
          >
            {index < at ? <Symbol name="checkmark.thick" className="size-2.5" /> : index + 1}
          </span>
          <span className={cn("text-[12px]", index === at ? "font-medium text-ink" : "text-muted")}>{step}</span>
        </li>
      ))}
    </ol>
  );
}

export function StepFooter({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2 pt-1">{children}</div>;
}

export function SetupError({ error }: { error: string | null }) {
  return error ? (
    <Notice tone="err" role="alert">
      {error}
    </Notice>
  ) : null;
}

function keyName(path: string | null | undefined) {
  return path ? (path.split(/[\\/]/).pop() ?? path) : "";
}

export function ChooseStep({
  setup,
  saved,
  moving,
  keyPath,
}: {
  setup: ServerSetup;
  saved: AgentServer[];
  moving: AgentServer | null;
  keyPath: string | null | undefined;
}) {
  const checking = setup.phase.kind === "choose" && setup.phase.checking;
  const [open, setOpen] = useState(Boolean(setup.password));
  const [reveal, setReveal] = useState(false);
  const [only, setOnly] = useState("");
  const now = useMinuteClock();
  useEffect(() => {
    if (setup.error && /password|login|sign in|auth|denied|user|port between/i.test(setup.error)) setOpen(true);
  }, [setup.error]);
  const all = foundMachines(setup.found, saved, setup.recognized, moving);
  const machines = foundMachines(setup.found, saved, setup.recognized, moving, setup.host);
  // An address that matches nothing nearby should not hide the list.
  const shown = machines.length ? machines : all;
  const groups = groupMachines(all, moving);
  const matching = groupMachines(shown, moving);
  const narrowed = matching.filter((group) => group.id === only);
  const visible = narrowed.length ? narrowed : matching;
  const method = setup.password.trim() ? "password" : moving ? "saved login" : keyPath ? `key ${keyName(keyPath)}` : "SSH key";

  function pick(row: FoundMachine) {
    if (checking) return;
    const user = !moving && row.saved ? row.saved.user : undefined;
    setup.connect({ host: row.host, port: row.port, user });
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      {moving ? (
        <div className={cn(surface, "flex items-center gap-3 px-3.5 py-3")}>
          <Tile icon={machineKind(moving.host).icon} />
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-muted">Current address</div>
            <div className="truncate font-mono text-[12px] text-ink">{loginLabel(moving)}</div>
          </div>
          <Button
            size="sm"
            variant="toolbar"
            disabled={checking}
            onClick={() => {
              setup.setHost(moving.host);
              setup.setPort(String(moving.port));
              setOpen(true);
            }}
          >
            Edit login only
          </Button>
        </div>
      ) : null}

      <form
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!checking) setup.connect();
        }}
      >
        <div className={cn(surface, "p-3.5")}>
          <label htmlFor="server-address" className="mb-2 block text-[13px] font-medium text-ink">
            {moving ? "New address" : "Address"}
          </label>
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <Input
                id="server-address"
                autoFocus
                value={setup.host}
                readOnly={checking}
                onChange={(event) => setup.setHost(event.target.value)}
                onBlur={setup.tidyAddress}
                placeholder="Hostname, IP address, or user@host"
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
              />
            </div>
            {checking ? (
              <Button onClick={setup.back}>Cancel</Button>
            ) : (
              <Button type="submit" variant="primary" disabled={!setup.canConnect}>
                Continue
              </Button>
            )}
          </div>
          {checking ? (
            <div className="mt-3 flex items-center gap-2 text-[12px] text-muted" aria-live="polite">
              <GridLoader size={12} label="Connecting" />
              <span className="truncate">Connecting to {setup.host} and looking for TwanAgent…</span>
            </div>
          ) : (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
              className={cn("-ml-1.5 mt-2 flex h-7 max-w-full items-center gap-1.5 rounded-[6px] px-1.5 text-[12px] text-muted hover:bg-wash hover:text-ink", pressable)}
            >
              <Symbol name="person" className="size-3.5" />
              <span className="truncate">
                Sign in as <span className="text-ink">{setup.user || "…"}</span> with {method}
                {setup.port !== "22" ? ` on port ${setup.port || "…"}` : ""}
              </span>
              <Symbol name={open ? "chevron.up" : "chevron.down"} className="size-3" />
            </button>
          )}
          {open && !checking ? (
            <div className="mt-2 grid gap-3 border-t border-ink/[0.06] pt-3">
              <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-3">
                <Field label="SSH user">
                  <Input value={setup.user} onChange={(event) => setup.setUser(event.target.value)} spellCheck={false} autoComplete="off" autoCapitalize="off" />
                </Field>
                <Field label="Port">
                  <Input value={setup.port} inputMode="numeric" onChange={(event) => setup.setPort(event.target.value)} />
                </Field>
              </div>
              <Field
                label="SSH password"
                hint="Only used to sign in over SSH. It is stored in the system keychain and is never the server token."
              >
                <span className="relative block">
                  <Input
                    type={reveal ? "text" : "password"}
                    value={setup.password}
                    onChange={(event) => setup.setPassword(event.target.value)}
                    placeholder={moving ? "Leave empty to keep the saved login" : keyPath ? "Leave empty to use your SSH key" : "Optional"}
                    autoComplete="new-password"
                    className="pr-9! font-normal"
                  />
                  <span className="absolute top-0.5 right-0.5">
                    <IconButton tone="flat" label={reveal ? "Hide password" : "Show password"} onClick={() => setReveal((value) => !value)}>
                      <Symbol name={reveal ? "eye.slash" : "eye"} className="size-3.5" />
                    </IconButton>
                  </span>
                </span>
              </Field>
            </div>
          ) : null}
        </div>
        <SetupError error={setup.error} />
      </form>

      <Section
        title="Nearby machines"
        aside={
          setup.scanning ? (
            <span className="flex items-center gap-2 text-[12px] text-muted">
              <GridLoader size={12} label="Scanning" />
              Scanning
            </span>
          ) : (
            <span className="flex items-center gap-1.5 text-[12px] text-muted">
              {setup.scannedAt ? <span className="tabular-nums">Scanned {scannedAgo(setup.scannedAt, now)}</span> : null}
              <Button size="sm" variant="toolbar" className="text-muted!" onClick={setup.rescan}>
                <Symbol name="arrow.clockwise" className="size-3" />
                Scan again
              </Button>
            </span>
          )
        }
      >
        {shown.length ? (
          <>
            {groups.length > 1 ? (
              <div role="group" aria-label="Filter by network" className="flex flex-wrap gap-1.5 pb-1">
                <GroupChip label="All" count={all.length} on={!narrowed.length} onClick={() => setOnly("")} />
                {groups.map((group) => (
                  <GroupChip
                    key={group.id}
                    label={group.range || group.title}
                    mono={Boolean(group.range)}
                    count={group.rows.length}
                    on={narrowed.length > 0 && only === group.id}
                    onClick={() => setOnly(only === group.id ? "" : group.id)}
                  />
                ))}
              </div>
            ) : null}
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
              {visible.map((group) => (
                <section key={group.id} aria-label={groupName(group)}>
                  <Card>
                    <div className="flex h-9 items-center gap-2 bg-ink/[0.02] px-3.5 text-[12px]">
                      <Symbol name={group.icon} className={cn("size-3.5 shrink-0", group.id === "match" ? "text-accent" : "text-muted")} />
                      <h4 className="m-0 truncate text-[12px] font-medium text-ink/85">{group.title}</h4>
                      {group.range ? <span className="truncate font-mono text-[11px] text-muted">{group.range}</span> : null}
                      <span className="ml-auto text-muted tabular-nums">{group.rows.length}</span>
                    </div>
                    {group.rows.map((row) => (
                      <MachineRow
                        key={row.host}
                        row={row}
                        moving={moving}
                        grouped={group.id !== "match"}
                        active={checking && setup.host === row.host}
                        disabled={checking}
                        onPick={() => pick(row)}
                      />
                    ))}
                  </Card>
                </section>
              ))}
            </div>
          </>
        ) : setup.scanning ? (
          <Card>
            {[0, 1, 2].map((index) => (
              <div key={index} aria-hidden className="flex items-center gap-3 px-3.5 py-2.5">
                <span className="size-8 animate-pulse rounded-[8px] bg-ink/[0.06]" />
                <span className="grid gap-1.5">
                  <span className="h-2.5 w-32 animate-pulse rounded-full bg-ink/[0.08]" />
                  <span className="h-2 w-20 animate-pulse rounded-full bg-ink/[0.05]" />
                </span>
              </div>
            ))}
          </Card>
        ) : (
          <div className={cn(surface, "px-4 py-6 text-center text-[12px] leading-relaxed text-muted")}>
            No machines answered on SSH. Type an address above.
          </div>
        )}
        <p className="m-0 px-0.5 text-[12px] leading-relaxed text-muted">
          {moving
            ? "Projects, chats, and usage stay with this server. Nothing changes until you confirm."
            : `Connects over SSH and checks for TwanAgent before anything is saved on ${thisComputer()}.`}
        </p>
      </Section>
    </div>
  );
}

function useMinuteClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

const groupName = (group: MachineGroup) => [group.title, group.range].filter(Boolean).join(" ");

function GroupChip({ label, mono, count, on, onClick }: { label: string; mono?: boolean; count: number; on: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] whitespace-nowrap",
        pressable,
        on ? "bg-ink/12 text-ink" : "bg-ink/[0.04] text-muted hover:bg-ink/[0.08] hover:text-ink",
      )}
    >
      <span className={mono ? "font-mono text-[11px]" : undefined}>{label}</span>
      <span className="text-[11px] tabular-nums opacity-60">{count}</span>
    </button>
  );
}

const OS_NAMES: Record<string, string> = { linux: "Linux", windows: "Windows", android: "Android", freebsd: "FreeBSD" };

function MachineRow({
  row,
  moving,
  grouped,
  active,
  disabled,
  onPick,
}: {
  row: FoundMachine;
  moving: AgentServer | null;
  /** The group's heading already says where this machine is. */
  grouped: boolean;
  active: boolean;
  disabled: boolean;
  onPick: () => void;
}) {
  const match = Boolean(moving && row.moved && row.saved?.id === moving.id);
  const current = Boolean(moving && !row.moved && row.saved?.id === moving.id);
  const title = row.named ? row.title : (row.saved?.name ?? row.title);
  const place = grouped ? (OS_NAMES[row.os] ?? row.os) : row.subnet || (row.kind.place === title ? "" : row.kind.place);
  const detail = [title !== row.host ? hostLabel(row) : row.port !== 22 ? `Port ${row.port}` : "", place].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className={cn(
        "group flex w-full items-center gap-3 px-3.5 py-2.5",
        rowPress,
        active ? "bg-accent/10" : disabled && "opacity-50",
      )}
    >
      <Tile icon={row.kind.icon} tone={match || active ? "accent" : "muted"} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-[1.35] text-ink">{title}</span>
        {detail ? <span className="block truncate text-[12px] leading-[1.45] text-muted">{detail}</span> : null}
      </span>
      {match ? (
        <Tag tone="accent">Looks like {moving?.name}</Tag>
      ) : current ? (
        <Tag>Current</Tag>
      ) : row.saved && row.moved ? (
        <Tag tone="accent" title={`Same SSH host key as ${row.saved.name}, saved at ${hostLabel(row.saved)}`}>
          {row.named ? `Looks like ${row.saved.name}` : "New address"}
        </Tag>
      ) : row.saved ? (
        <Tag>{moving || (row.named && row.saved.name !== row.title) ? `Saved as ${row.saved.name}` : "Added"}</Tag>
      ) : null}
      <span className="flex w-4 shrink-0 justify-center text-muted">
        {active ? <GridLoader size={12} label="Connecting" /> : <Symbol name="chevron.right" className="size-3.5 transition-transform group-hover:translate-x-0.5" />}
      </span>
    </button>
  );
}
