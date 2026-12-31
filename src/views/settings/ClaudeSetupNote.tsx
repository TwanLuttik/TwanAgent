import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/Button";
import { focusRing } from "../../components/ui/styles";
import { CLAUDE_CODE_URL, CLAUDE_KEYS_URL, claudeLoginCommand } from "../../lib/claude-accounts";
import { cn } from "../../lib/cn";
import { cliSignedIn, type DetectedCli } from "../../lib/provider-overview";
import { refreshClaudeCli } from "../../lib/provider-status";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { AccountRow } from "./AccountRow";
import { CopyAction } from "./SettingsList";

function Link({ url, children }: { url: string; children: ReactNode }) {
  const { setFlash } = useApp();
  return (
    <button
      type="button"
      className={cn("cursor-pointer rounded-[3px] text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink", focusRing)}
      onClick={() => void api.openUrl(url).catch((err) => setFlash({ kind: "err", text: String(err) }))}
    >
      {children}
    </button>
  );
}

/** Where to get an Anthropic API key. */
export function ClaudeKeyNote() {
  return (
    <>
      Billed per token, separate from a Claude subscription. <Link url={CLAUDE_KEYS_URL}>Get a key</Link>
    </>
  );
}

/** The note under the Claude CLI row, or nothing when there is nothing to explain. */
export function claudeCliNote(cli: DetectedCli | null, offer: boolean, hasKey: boolean, onConnected?: () => void) {
  if (!cli) return null;
  if (cliSignedIn(cli)) {
    if (cli.login !== "subscription") return null;
    return (
      <p className="m-0 text-[12px] leading-relaxed text-muted">
        {hasKey
          ? "Your API key comes first. Without one, chats run on this login."
          : "Chats run through Claude Code on this computer and count toward your Claude plan."}
      </p>
    );
  }
  return offer ? <ClaudeSignIn command={claudeLoginCommand(cli.version)} onConnected={onConnected} /> : null;
}

/** Stands in for the CLI row when Claude Code is not installed. */
export function ClaudeInstallRow({ onConnected }: { onConnected?: () => void }) {
  return (
    <AccountRow kind="cli" title="Claude subscription" detail="Claude Code isn’t installed">
      <ClaudeSignIn command="" onConnected={onConnected} />
    </AccountRow>
  );
}

/** How to sign in to Claude Code. Without a command, it has to be installed first. */
function ClaudeSignIn({ command, onConnected }: { command: string; onConnected?: () => void }) {
  const [check, setCheck] = useState<"idle" | "checking" | "missing">("idle");

  async function recheck(quiet: boolean) {
    if (!quiet) setCheck("checking");
    try {
      const next = await refreshClaudeCli();
      if (cliSignedIn(next)) onConnected?.();
      else if (!quiet) setCheck("missing");
    } catch {
      if (!quiet) setCheck("missing");
    }
  }

  const onReturn = useRef(recheck);
  onReturn.current = recheck;
  // The login happens in a terminal. Look again when this window comes back.
  useEffect(() => {
    const onFocus = () => void onReturn.current(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  return (
    <div className="grid gap-2 rounded-[10px] bg-ink/[0.04] px-3 py-2.5 text-[12px] leading-relaxed text-muted">
      <p className="m-0">
        {command
          ? "Use your Claude subscription. Run this in a terminal and sign in to Claude Code."
          : "Use your Claude subscription. Install Claude Code, then sign in to it."}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1">
          {command ? (
            <>
              <code className="truncate font-mono text-[11px] text-ink select-text">{command}</code>
              <CopyAction text={command} label="Copy command" />
            </>
          ) : (
            <Link url={CLAUDE_CODE_URL}>Get Claude Code</Link>
          )}
        </span>
        <Button size="sm" disabled={check === "checking"} onClick={() => void recheck(false)}>
          {check === "checking" ? "Checking…" : "Check again"}
        </Button>
      </div>
      {check === "missing" ? (
        <p className="m-0 text-warn" role="status">
          No Claude Code login found yet. Finish signing in, or add an API key below.
        </p>
      ) : null}
    </div>
  );
}
