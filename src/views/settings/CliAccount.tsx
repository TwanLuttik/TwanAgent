import { Button } from "../../components/Button";
import { Symbol } from "../../components/Symbol";
import { maskEmail } from "../../lib/mask";
import { Line } from "./SettingsChrome";

/** A provider CLI the app found on this machine. */
export type DetectedCli = {
  installed: boolean;
  path: string;
  version: string | null;
  logged_in: boolean;
  email: string | null;
  update?: string;
};

/** One account row for a detected CLI, with version, path, and login under it. */
export function CliAccount({
  cli,
  name,
  revealed = false,
  onToggleReveal,
  updating = false,
  onUpdate,
  active = false,
  busy = false,
  onUse,
}: {
  cli: DetectedCli | null;
  /** Row title when the CLI has no email, such as "Grok CLI". */
  name: string;
  revealed?: boolean;
  onToggleReveal?: () => void;
  updating?: boolean;
  onUpdate?: () => void;
  active?: boolean;
  busy?: boolean;
  /** When set, this login can be chosen for chats. */
  onUse?: () => void;
}) {
  const detected = cli?.installed ? cli : null;
  if (!detected) return null;
  const email = detected.email?.trim() ?? "";
  const login = detected.logged_in ? (email ? maskEmail(email, revealed) : "Signed in") : "Not signed in";
  const canUpdate = Boolean(detected.update && detected.update !== detected.version);
  return (
    <div className="divide-y">
      <div className="flex items-center gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <p className="m-0 truncate text-[13px] text-ink">{detected.logged_in && email ? login : name}</p>
          <p className="m-0 truncate text-[12px] text-muted">{detected.logged_in ? "CLI login" : "Not signed in"}</p>
        </div>
        {onUse ? (
          <Button size="sm" disabled={busy || active} onClick={onUse}>
            {active ? "In use" : busy ? "Saving…" : "Use"}
          </Button>
        ) : null}
      </div>
      <Line
        nested
        label="CLI"
        value={detected.version || "Installed"}
        tone="ok"
        action={
          canUpdate ? (
            <button
              type="button"
              disabled={updating}
              title={`Install ${detected.update}`}
              onClick={onUpdate}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-ok/15 px-2 py-0.5 text-[11px] font-medium text-ok hover:bg-ok/25 disabled:opacity-60"
            >
              <Symbol name="arrow.up" className={`size-2.5 ${updating ? "animate-pulse" : ""}`} />
              {updating ? "Updating…" : detected.update}
            </button>
          ) : null
        }
      />
      <Line nested label="Path" value={detected.path || "Not found"} mono title={detected.path} />
      <Line
        nested
        label="Login"
        value={login}
        tone={detected.logged_in ? "ok" : "err"}
        title={detected.email ?? login}
        action={
          detected.email && onToggleReveal ? (
            <button
              type="button"
              aria-label={revealed ? "Hide email" : "Show email"}
              onClick={onToggleReveal}
              className="flex size-5 items-center justify-center rounded text-muted hover:bg-wash hover:text-ink"
            >
              <Symbol name={revealed ? "eye.slash" : "eye"} className="size-3.5" />
            </button>
          ) : null
        }
      />
    </div>
  );
}
