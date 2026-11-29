import { useEffect, useState } from "react";
import type { McpCatalogRow } from "../lib/tauri";
import * as api from "../lib/tauri";
import { useApp } from "../state/app-state";
import { Choice, Group, Page } from "./settings/SettingsChrome";

const MCP_MODES = [
  { id: "default", label: "Default" },
  { id: "on", label: "On" },
  { id: "off", label: "Off" },
] as const;

export function ProjectSettingsView({
  name,
  path,
  hosted = false,
  onClose,
}: {
  name: string;
  path: string;
  /** Paired-machine projects follow that machine's grok config, not this database. */
  hosted?: boolean;
  onClose?: () => void;
}) {
  const { setFlash } = useApp();
  const [servers, setServers] = useState<McpCatalogRow[]>([]);

  function reload() {
    void api.mcpCatalog(path).then(setServers).catch((err) => setFlash({ kind: "err", text: String(err) }));
  }

  useEffect(() => {
    if (hosted) return;
    reload();
  }, [path, hosted]);

  useEffect(() => {
    if (!onClose) return;
    const close = onClose;
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="min-h-0 flex-1 overflow-auto px-8 py-6">
      <div className="grid w-full max-w-[960px] gap-5">
        <Page title="Project" text={name}>
          <Group title="Folder">
            <p className="m-0 px-3.5 py-3 font-mono text-[12px] leading-relaxed break-all text-ink">{path}</p>
          </Group>
          <Group title="MCP" text={hosted ? "This project runs on a paired machine. Turn a server on or off from the chat MCP list. That writes the machine." : "Default follows the app. On and Off apply only to this project."}>
            {hosted || servers.length === 0 ? (
              hosted ? null : <p className="m-0 px-3.5 py-3 text-[12px] text-muted">No servers yet.</p>
            ) : null}
            {hosted
              ? null
              : servers.map((row) => {
              const mode = row.project_enabled == null ? "default" : row.project_enabled ? "on" : "off";
              return (
                <Choice
                  key={row.name}
                  title={row.name}
                  text={`${row.transport === "http" ? "HTTP" : "Local"} · ${row.enabled ? "On" : "Off"} for this project`}
                  value={mode}
                  options={MCP_MODES}
                  onChange={(next) => {
                    void api
                      .mcpSetProject(path, row.name, next)
                      .then(reload)
                      .catch((err) => setFlash({ kind: "err", text: String(err) }));
                  }}
                />
              );
            })}
          </Group>
        </Page>
      </div>
    </div>
  );
}
