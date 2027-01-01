import { useState, type ReactNode } from "react";
import { useServerSetup, type SetupDone } from "../../hooks/useServerSetup";
import { useGuardedEdit, type ReportEdit } from "../../hooks/useServersGuard";
import { cn } from "../../lib/cn";
import type { DetectedMcpServer } from "../../lib/mcp";
import { WINDOWS_SYNC_NOTE } from "../../lib/remote-path";
import { hostLabel, initialKeys, isWindowsHost } from "../../lib/server-add";
import { setupStage } from "../../lib/server-guard";
import * as api from "../../lib/tauri";
import type { AgentServer, ServerInspection, ServerProviderKeys, SshDefaults } from "../../lib/tauri";
import { Symbol } from "../Symbol";
import { Button, Select, Switch } from "../ui";
import { ChooseStep, SetupError, StepFooter, Stepper } from "./ConnectSteps";
import { TrustStep } from "./TrustStep";
import { ReviewStep } from "./ReviewStep";
import { HeaderBack, InHeader } from "./ServersHeader";
import {
  Card,
  Item,
  keyHere,
  Notice,
  PageTitle,
  PROVIDERS,
  ProviderMark,
  rowPress,
  Section,
  Tag,
  thisComputer,
  Tile,
  type CopyProgress,
  type LocalKeys,
  type ProviderId,
} from "./ServerChrome";

export function McpLoginSelect({
  value,
  servers,
  disabled,
  onChange,
}: {
  value: string;
  servers: DetectedMcpServer[];
  disabled: boolean;
  onChange: (name: string) => void;
}) {
  const http = servers.filter((row) => row.transport === "http");
  if (!http.length) return null;
  return (
    <label className="grid gap-1.5 text-[12px] text-muted">
      Sign in before sending
      <Select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">Send the logins already on {thisComputer()}</option>
        {http.map((row) => (
          <option key={row.name} value={row.name}>
            {row.name}
            {row.authed ? " · signed in" : ""}
          </option>
        ))}
      </Select>
    </label>
  );
}

export function ServerSetupFlow({
  moving,
  saved,
  defaults,
  localKeys,
  localMcp,
  copies,
  guard,
  onCancel,
  onDone,
  onKeysCopied,
}: {
  moving: AgentServer | null;
  saved: AgentServer[];
  defaults: SshDefaults;
  localKeys: LocalKeys;
  localMcp: DetectedMcpServer[];
  copies: Record<string, CopyProgress>;
  guard: ReportEdit;
  onCancel: () => void;
  onDone: (done: SetupDone) => void;
  onKeysCopied: (id: string, copied: ProviderId[], keys: ServerProviderKeys) => void;
}) {
  const setup = useServerSetup({ moving, defaults, saved, onDone });
  const { phase } = setup;

  const checking = (phase.kind === "choose" || phase.kind === "trust") && phase.checking;
  const deeper = phase.kind !== "choose" || checking;
  const leave = phase.kind === "keys" ? () => void setup.finish() : onCancel;
  useGuardedEdit(guard, {
    hold: {
      kind: "setup",
      moving: moving?.name ?? null,
      deeper,
      stage: setupStage({
        phase: phase.kind,
        checking,
        working: setup.working,
        host: setup.host,
        password: setup.password,
        user: setup.user,
        port: setup.port,
        startUser: moving?.user ?? defaults.user,
        startPort: moving?.port ?? 22,
      }),
    },
    step: () => {
      if (setup.working) return;
      if (deeper) setup.back();
      else onCancel();
    },
    exit: leave,
  });

  const at = phase.kind === "keys" ? 2 : phase.kind === "review" ? 1 : 0;
  const steps = moving ? ["New address", "Confirm"] : ["Connect", "Review", "Keys"];
  const [title, intro] =
    phase.kind === "trust"
      ? ["Trust this machine", "Make sure you are connecting to the machine you expect."]
      : phase.kind === "review"
        ? moving
          ? ["Confirm the change", `This is what answered at ${hostLabel(phase.login)}.`]
          : ["Review server", `This is what was found at ${hostLabel(phase.login)}.`]
        : phase.kind === "keys"
          ? ["Bring your keys", "Models only run on this server when their provider key is there."]
          : moving
            ? [`Change address of ${moving.name}`, "Pick where this server lives now, or update how you sign in."]
            : ["Add a server", "Connect over SSH to run projects and chats on another machine."];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <HeaderBack label={moving ? moving.name : "Servers"} disabled={setup.working} onClick={leave} />
      <InHeader at="actions">
        <div className="mr-2">
          <Stepper steps={steps} at={at} />
        </div>
      </InHeader>
      <PageTitle title={title} intro={intro} />
      {phase.kind === "choose" ? <ChooseStep setup={setup} saved={saved} moving={moving} keyPath={defaults.key_path} /> : null}
      {phase.kind === "trust" ? (
        <TrustStep
          key={phase.prompt.fingerprint}
          prompt={phase.prompt}
          login={phase.login}
          known={phase.known}
          checking={phase.checking}
          moving={moving}
          error={setup.error}
          onBack={setup.back}
          onTrust={() => void setup.trust()}
        />
      ) : null}
      {phase.kind === "review" ? (
        <ReviewStep
          setup={setup}
          found={phase.found}
          login={phase.login}
          work={phase.work}
          moving={moving}
          copy={phase.work.kind === "adding" && phase.work.serverId ? (copies[phase.work.serverId] ?? null) : null}
        />
      ) : null}
      {phase.kind === "keys" ? (
        <KeysStep
          server={phase.server}
          found={phase.found}
          localKeys={localKeys}
          localMcp={localMcp}
          saving={phase.saving}
          error={setup.error}
          onSkip={() => void setup.finish()}
          onFinish={(ids, mcp) =>
            void setup.finish(async (server) => {
              if (ids.length) onKeysCopied(server.id, ids, await api.copyServerProviderKeys(server.id, ids, true));
              if (mcp) await api.syncServerCapabilities(server.id, mcp.name || undefined);
            })
          }
        />
      ) : null}
    </div>
  );
}

function KeysStep({
  server,
  found,
  localKeys,
  localMcp,
  saving,
  error,
  onSkip,
  onFinish,
}: {
  server: AgentServer;
  found: ServerInspection;
  localKeys: LocalKeys;
  localMcp: DetectedMcpServer[];
  saving: boolean;
  error: string | null;
  onSkip: () => void;
  onFinish: (ids: ProviderId[], mcp: { name: string } | null) => void;
}) {
  const available = PROVIDERS.filter((row) => keyHere(localKeys, row.id));
  const [picked, setPicked] = useState<ProviderId[] | null>(null);
  const [mcp, setMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  // Until the user touches a switch, follow the keys that may still be loading.
  const chosen = picked ?? initialKeys(available.map((row) => row.id), found.providers);
  const missing = PROVIDERS.filter((row) => !keyHere(localKeys, row.id));
  const anything = chosen.length > 0 || mcp;
  const toggle = (id: ProviderId) => setPicked(chosen.includes(id) ? chosen.filter((item) => item !== id) : [...chosen, id]);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <Notice tone="ok" title={`${server.name} is ready`} />
      <Section title="Provider keys">
        <Card>
          {available.map((provider) => {
            const on = chosen.includes(provider.id);
            const there = found.providers.includes(provider.id);
            return (
              <ToggleRow
                key={provider.id}
                on={on}
                disabled={saving}
                onToggle={() => toggle(provider.id)}
                icon={<ProviderMark provider={provider} />}
                title={provider.label}
                detail={there ? (on ? "Replaces the key on the server" : "Keeps the key already on the server") : `Saved on ${thisComputer()}`}
                tag={there ? <Tag tone="ok">On server</Tag> : null}
              />
            );
          })}
          {missing.map((provider) =>
            found.providers.includes(provider.id) ? (
              <Item key={provider.id} icon={<ProviderMark provider={provider} />} title={provider.label} detail="Already on the server">
                <Tag tone="ok">On server</Tag>
              </Item>
            ) : null,
          )}
          {available.length === 0 && found.providers.length === 0 ? (
            <p className="m-0 px-3.5 py-4 text-[12px] leading-relaxed text-muted">
              No provider keys are saved on {thisComputer()}. Add one in Settings, then copy it from the server page.
            </p>
          ) : null}
        </Card>
        {available.length > 0 && missing.some((row) => !found.providers.includes(row.id)) ? (
          <p className="m-0 px-0.5 text-[12px] leading-relaxed text-muted">
            No key saved for{" "}
            {missing
              .filter((row) => !found.providers.includes(row.id))
              .map((row) => row.label)
              .join(", ")}
            .
          </p>
        ) : null}
      </Section>
      <Section title="Tools">
        <Card>
          <ToggleRow
            on={mcp}
            disabled={saving}
            onToggle={() => setMcp((value) => !value)}
            icon={<Tile icon="rectangle.stack" />}
            title="MCP servers and skills"
            detail={isWindowsHost(found.os) ? `Send the ones set up on ${thisComputer()}. ${WINDOWS_SYNC_NOTE}` : `Send the ones set up on ${thisComputer()}`}
          />
          {mcp && localMcp.some((row) => row.transport === "http") ? (
            <div className="py-3 pr-3.5 pl-[58px]">
              <McpLoginSelect value={mcpName} servers={localMcp} disabled={saving} onChange={setMcpName} />
            </div>
          ) : null}
        </Card>
      </Section>
      <div className="grid gap-3">
        <SetupError error={error} />
        <StepFooter>
          {anything ? (
            <Button disabled={saving} onClick={onSkip}>
              Skip
            </Button>
          ) : null}
          <Button variant="primary" disabled={saving} onClick={() => (anything ? onFinish(chosen, mcp ? { name: mcpName } : null) : onSkip())}>
            {saving ? "Sending…" : anything ? "Send and finish" : "Finish"}
            {saving ? null : <Symbol name="checkmark" className="size-3.5" />}
          </Button>
        </StepFooter>
      </div>
    </div>
  );
}

function ToggleRow({
  on,
  disabled,
  onToggle,
  icon,
  title,
  detail,
  tag,
}: {
  on: boolean;
  disabled: boolean;
  onToggle: () => void;
  icon: ReactNode;
  title: string;
  detail: string;
  tag?: ReactNode;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={disabled}
      onClick={onToggle}
      className={cn("flex w-full items-center gap-3 px-3.5 py-2.5 disabled:opacity-60", rowPress)}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-[1.35] text-ink">{title}</span>
        <span className="block truncate text-[12px] leading-[1.45] text-muted">{detail}</span>
      </span>
      {tag}
      <Switch on={on} />
    </button>
  );
}
