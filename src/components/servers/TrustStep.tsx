import { useHostCheck } from "../../hooks/useHostCheck";
import { fingerprintCommand, hostLabel, keySourceText, previewView } from "../../lib/server-add";
import type { AgentServer, HostPrompt, ServerLogin } from "../../lib/tauri";
import { GridLoader } from "../GridLoader";
import { Button } from "../ui";
import { SetupError, StepFooter } from "./ConnectSteps";
import { Card, Item, Notice, Tag, thisComputer, Tile } from "./ServerChrome";

const previewIcon = { installed: "checkmark.circle.fill", broken: "exclamationmark.triangle.fill", missing: "arrow.down.to.line" } as const;

export function TrustStep({
  prompt,
  login,
  known,
  checking,
  moving,
  error,
  onBack,
  onTrust,
}: {
  prompt: HostPrompt;
  login: ServerLogin;
  known: string | null;
  checking: boolean;
  moving: AgentServer | null;
  error: string | null;
  onBack: () => void;
  onTrust: () => void;
}) {
  const { state, check, run } = useHostCheck(login, prompt, moving?.id ?? null);
  const verdict = check?.key.verdict;
  const verified = verdict === "verified";
  const mismatch = verdict === "mismatch";
  const source = check ? keySourceText(check.key.source, thisComputer()) : "";
  const manual = verified ? null : fingerprintCommand(prompt.host, prompt.key_type);
  const preview = check?.preview ?? null;
  const view = preview ? previewView(preview) : null;
  const risky = prompt.changed || mismatch;

  return (
    <div className="grid gap-4">
      {prompt.changed ? (
        <Notice tone="err" title={`The host key for ${hostLabel(prompt)} changed`}>
          {known
            ? `It now matches the key saved for ${known}.`
            : verified
              ? `The new key matches ${source}.`
              : "This happens when a machine is reinstalled or another machine took over the address. It can also mean someone is intercepting the connection."}
        </Notice>
      ) : mismatch ? (
        <Notice tone="err" title="This fingerprint does not match">
          It differs from {source}. The machine may have been reinstalled, or someone may be intercepting the connection.
        </Notice>
      ) : moving && !moving.host.endsWith("@orb") && !prompt.host.endsWith("@orb") ? (
        <Notice tone="warn" title={`This is not the host key saved for ${moving.name}`}>
          {verified ? `It does match ${source}.` : "Compare the fingerprint before continuing."} The next step checks whether TwanAgent recognizes this server.
        </Notice>
      ) : verified ? (
        <Notice tone="ok" title={`${hostLabel(prompt)} is verified`}>
          This fingerprint matches {source}.
        </Notice>
      ) : (
        <Notice tone="accent" icon="lock" title={`First connection to ${hostLabel(prompt)}`}>
          Compare this fingerprint with the one on the machine. You only confirm it once.
        </Notice>
      )}
      <Card>
        <div className="px-3.5 py-3">
          <div className="flex min-h-5 items-center justify-between gap-2 text-[12px] text-muted">
            <span className="flex items-center gap-2">
              Fingerprint
              {verified ? <Tag tone="ok">Verified</Tag> : mismatch ? <Tag tone="err">Mismatch</Tag> : null}
            </span>
            <span className="font-mono text-[11px]">{prompt.key_type}</span>
          </div>
          <div className="mt-1.5 font-mono text-[13px] leading-relaxed break-all text-ink select-text">{prompt.fingerprint}</div>
        </div>
        {manual ? (
          <div className="px-3.5 py-3 text-[12px] text-muted">
            {verdict === "unknown" ? `TwanAgent found no saved key for this machine on ${thisComputer()}. ` : ""}
            To check it, run this on {manual.where === "here" ? thisComputer() : "the machine"}:
            <code className="mt-1 block font-mono text-[11px] break-all text-ink/80 select-text">{manual.command}</code>
          </div>
        ) : null}
      </Card>
      <Card>
        <div aria-live="polite">
          {state.kind === "checking" ? (
            <Item icon={<Tile icon="server.rack" />} title="Checking the TwanAgent version…">
              <GridLoader size={12} label="Checking version" />
            </Item>
          ) : state.kind === "failed" ? (
            <Item icon={<Tile icon="exclamationmark.triangle" tone="warn" />} title="Could not check the version" detail={state.error}>
              <Button size="sm" className="shrink-0" disabled={checking} onClick={() => run(Boolean(state.last?.can_ask))}>
                Try again
              </Button>
            </Item>
          ) : preview && view ? (
            <Item icon={<Tile icon={previewIcon[preview.presence]} tone={view.tone} />} title={view.title} detail={view.text} />
          ) : (
            <Item
              icon={state.check.failed ? <Tile icon="exclamationmark.triangle" tone="warn" /> : <Tile icon="server.rack" />}
              title={state.check.failed ? "Could not check the version" : state.check.can_ask ? "TwanAgent version not checked yet" : "TwanAgent version"}
              detail={state.check.note.charAt(0).toUpperCase() + state.check.note.slice(1)}
            >
              {state.check.can_ask ? (
                <Button size="sm" className="shrink-0" disabled={checking} onClick={() => run(true)}>
                  {state.check.failed ? "Try again" : "Check version"}
                </Button>
              ) : null}
            </Item>
          )}
        </div>
      </Card>
      <SetupError error={error} />
      <StepFooter>
        <Button onClick={onBack} disabled={checking}>
          Back
        </Button>
        <Button variant={risky ? "danger" : "primary"} disabled={checking} onClick={onTrust}>
          {checking ? "Connecting…" : prompt.changed ? "Trust new key" : mismatch ? "Trust anyway" : verified ? "Continue" : "Trust and continue"}
        </Button>
      </StepFooter>
    </div>
  );
}
