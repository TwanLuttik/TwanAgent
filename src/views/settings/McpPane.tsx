import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { McpMark } from "../../components/McpMark";
import { Switch } from "../../components/ui/switch";
import { McpAddDialog } from "../../components/McpAddDialog";
import { findMcpTemplate, mcpHost } from "../../lib/mcp";
import type { McpCatalogRow } from "../../lib/tauri";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Empty, Group, Page } from "./SettingsChrome";

export function McpPane() {
  const { setFlash } = useApp();
  const [rows, setRows] = useState<McpCatalogRow[]>([]);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState("");
  const [confirmRemove, setConfirmRemove] = useState("");

  function reload() {
    void api
      .mcpCatalog("")
      .then(setRows)
      .catch((err) => setFlash({ kind: "err", text: String(err) }));
  }

  useEffect(() => {
    reload();
  }, []);

  async function signIn(row: McpCatalogRow) {
    setBusy(row.name);
    try {
      if (row.authed) await api.mcpClearAuth(row.name);
      await api.mcpSignIn(row.name);
      setFlash({ kind: "ok", text: `Signed in to ${row.name}.` });
      reload();
    } catch (err) {
      setFlash({ kind: "err", text: String(err) });
    } finally {
      setBusy("");
    }
  }

  async function remove(name: string) {
    setBusy(name);
    try {
      await api.mcpRemove(name);
      setConfirmRemove("");
      setFlash({ kind: "ok", text: `Removed ${name}.` });
      reload();
    } catch (err) {
      setFlash({ kind: "err", text: String(err) });
    } finally {
      setBusy("");
    }
  }

  return (
    <Page
      title="MCP"
      text="Servers are saved in this app and offered to every model. A project can turn one on or off without changing this default."
      action={
        <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
          Add
        </Button>
      }
    >
      <Group title="Servers">
        {rows.length === 0 ? <Empty>No servers yet.</Empty> : null}
        {rows.map((row) => {
          const pending = confirmRemove === row.name;
          const locked = busy === row.name;
          const mark = findMcpTemplate(row)?.id ?? (row.transport === "http" ? "http" : "stdio");
          return (
            <div key={row.name} className="flex items-center gap-3 px-3.5 py-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={row.default_enabled}
                aria-label={`Default ${row.name}`}
                disabled={locked}
                onClick={() => {
                  void api
                    .mcpSetDefault(row.name, !row.default_enabled)
                    .then(reload)
                    .catch((err) => setFlash({ kind: "err", text: String(err) }));
                }}
                className="flex shrink-0 cursor-pointer"
              >
                <Switch on={row.default_enabled} />
              </button>
              <McpMark id={mark} className="size-7" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-ink">{row.name}</div>
                <div className="truncate text-[12px] text-muted" title={row.url || row.command}>
                  {serverMeta(row)}
                </div>
              </div>
              {row.transport === "http" ? (
                <Button size="sm" disabled={locked} onClick={() => void signIn(row)}>
                  {row.authed ? "Re-auth" : "Sign in"}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={pending ? "danger" : "toolbar-danger"}
                disabled={locked}
                onClick={() => {
                  if (!pending) {
                    setConfirmRemove(row.name);
                    return;
                  }
                  void remove(row.name);
                }}
              >
                {pending ? "Delete" : "Remove"}
              </Button>
            </div>
          );
        })}
      </Group>
      {adding ? (
        <McpAddDialog
          taken={rows.map((row) => row.name)}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            reload();
          }}
        />
      ) : null}
    </Page>
  );
}

function serverMeta(row: McpCatalogRow): string {
  const kind = row.transport === "http" ? "HTTP" : "Local";
  const detail = row.url ? mcpHost(row.url) : row.command;
  return detail ? `${kind} · ${detail}` : kind;
}
