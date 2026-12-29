import { useState } from "react";
import { findMcpTemplate, mcpPillSummary, type DetectedMcpServer } from "../lib/mcp";
import { Button } from "./Button";
import { DockShell } from "./DockShell";
import { McpAddDialog } from "./McpAddDialog";
import { McpMark } from "./McpMark";

export function McpDock({
  servers,
  busyName,
  onToggle,
  onEdit,
  onReauth,
  onAdded,
}: {
  servers: DetectedMcpServer[];
  busyName?: string | null;
  onToggle: (server: DetectedMcpServer, enabled: boolean) => void;
  onEdit: (server: DetectedMcpServer) => void;
  onReauth: (server: DetectedMcpServer) => void;
  onAdded: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const onCount = servers.filter((row) => row.enabled).length;
  return (
    <DockShell
      icon="cable.connector"
      summary={servers.length ? mcpPillSummary(servers) : "MCP"}
      meta={servers.length ? `${onCount}/${servers.length} on` : "None yet"}
      hint="On is this project only. Add saves a server for every project. Edit opens MCP settings."
    >
      <div className="space-y-1">
        <div className="flex justify-end px-1.5">
          <Button size="sm" onClick={() => setAdding(true)}>
            Add
          </Button>
        </div>
        {servers.map((server) => {
          const busy = busyName === server.name;
          return (
            <div
              key={server.sources.join("|") + server.name}
              className="flex items-center gap-2.5 rounded-xl px-1.5 py-1.5 hover:bg-wash"
            >
              <EnableSwitch
                on={server.enabled}
                disabled={busy}
                label={`Enable ${server.name}`}
                onClick={() => onToggle(server, !server.enabled)}
              />
              <McpMark
                id={findMcpTemplate({ name: server.name })?.id ?? (server.transport === "http" ? "http" : "stdio")}
                className="size-7"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] leading-5 font-medium text-ink">{server.name}</div>
                <div className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 whitespace-nowrap text-muted/75">
                  <span className="shrink-0">{server.transport === "http" ? "HTTP" : "Local"}</span>
                  {server.transport === "http" ? <AuthStatus authed={server.authed} /> : null}
                  <span className="min-w-0 truncate">{server.sources.join(" · ")}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {server.transport === "http" && !server.authed ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => onReauth(server)}
                    title="Sign in with OAuth"
                  >
                    Sign in
                  </Button>
                ) : null}
                {server.transport === "http" && server.authed ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => onReauth(server)}
                    title="Clear saved login and sign in again"
                  >
                    Re-auth
                  </Button>
                ) : null}
                <Button size="sm" disabled={busy} onClick={() => onEdit(server)} title="Open MCP settings">
                  Edit
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      {adding ? (
        <McpAddDialog
          taken={servers.map((row) => row.name)}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            onAdded();
          }}
        />
      ) : null}
    </DockShell>
  );
}

function AuthStatus({ authed }: { authed: boolean }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium ${
        authed ? "bg-ok/12 text-ok" : "bg-warn/15 text-warn"
      }`}
    >
      <span className={`size-1.5 rounded-full ${authed ? "bg-ok" : "bg-warn"}`} aria-hidden />
      {authed ? "Signed in" : "Not signed in"}
    </span>
  );
}

function EnableSwitch({
  on,
  disabled,
  label,
  onClick,
}: {
  on: boolean;
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors disabled:opacity-45 ${
        on ? "bg-accent" : "bg-inset"
      }`}
    >
      <span
        className={`absolute top-[2px] size-[14px] rounded-full bg-white shadow-sm transition-[left] ${
          on ? "left-[14px]" : "left-[2px]"
        }`}
      />
    </button>
  );
}
