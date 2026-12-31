import type { ReactNode } from "react";
import { maskEmail } from "../../lib/mask";
import { cliLoginName, cliSignedIn, cliUpdate, type DetectedCli } from "../../lib/provider-overview";
import { shortPath } from "../../lib/settings-projects";
import { AccountRow, UseAccountButton, type RowUsage } from "./AccountRow";
import { CliUpdateButton } from "./ProviderOverview";
import { CopyAction, RowAction } from "./SettingsList";

export type { DetectedCli };

/** One account row for a detected CLI, with its version, path, and limits. */
export function CliAccount({
  cli,
  name,
  loginCommand,
  revealed = false,
  onToggleReveal,
  updating = false,
  onUpdate,
  active = false,
  busy = false,
  usage,
  onUse,
  note,
}: {
  cli: DetectedCli | null;
  /** Row title when the CLI has no email, such as "Grok CLI". */
  name: string;
  /** The command that signs this CLI in. */
  loginCommand?: string;
  revealed?: boolean;
  onToggleReveal?: () => void;
  updating?: boolean;
  onUpdate?: () => void;
  active?: boolean;
  busy?: boolean;
  usage?: RowUsage;
  /** When set, this login can be chosen for chats. */
  onUse?: () => void;
  /** Shown under the limits. */
  note?: ReactNode;
}) {
  const ready = cliSignedIn(cli);
  if (!cli || (!cli.installed && !ready)) return null;
  const email = ready ? (cli.email?.trim() ?? "") : "";
  const update = cliUpdate(cli);
  const version = cli.version ? `CLI ${cli.version}` : "CLI";
  const how = cliLoginName(cli, email ? "CLI login" : "Signed in");
  return (
    <AccountRow
      kind="cli"
      title={email ? maskEmail(email, revealed) : name}
      detail={
        ready ? (
          `${how}${cli.version ? ` · ${cli.version}` : ""}`
        ) : (
          <>
            Not signed in · {version}
            {loginCommand ? (
              <>
                {" · Run "}
                <code className="font-mono text-[11px] text-ink/80 select-text">{loginCommand}</code>
              </>
            ) : null}
          </>
        )
      }
      active={active}
      usage={usage}
      actions={
        <>
          {update && onUpdate ? (
            <span className="mr-1 flex">
              <CliUpdateButton version={update} updating={updating} disabled={updating} onClick={onUpdate} />
            </span>
          ) : null}
          {email && onToggleReveal ? (
            <RowAction icon={revealed ? "eye.slash" : "eye"} label={revealed ? "Hide email" : "Show email"} onClick={onToggleReveal} />
          ) : null}
          {onUse ? <UseAccountButton busy={busy} onUse={onUse} /> : null}
        </>
      }
    >
      {note}
      {cli.path ? (
        <div className={`${note ? "mt-2 -mb-1" : "-my-1"} flex items-center gap-1 text-[11px] text-muted`}>
          <span className="truncate font-mono" title={cli.path}>
            {shortPath(cli.path)}
          </span>
          <CopyAction text={cli.path} />
        </div>
      ) : null}
    </AccountRow>
  );
}
