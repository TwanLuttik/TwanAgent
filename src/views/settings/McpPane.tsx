import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { McpAddDialog } from "../../components/McpAddDialog";
import type { McpCatalogRow } from "../../lib/tauri";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Group, Page } from "./SettingsChrome";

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
        {rows.length === 0 ? <p className="m-0 px-3.5 py-3 text-[12px] text-muted">No servers yet.</p> : null}
        {rows.map((row) => {
          const pending = confirmRemove === row.name;
          const locked = busy === row.name;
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
                className="shrink-0"
              >
                <span className={`relative block h-5 w-9 rounded-full ${row.default_enabled ? "bg-accent" : "bg-ink/20"}`}>
                  <span
                    className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow-sm transition-transform ${
                      row.default_enabled ? "translate-x-4" : ""
                    }`}
                  />
                </span>
              </button>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-ink">{row.name}</div>
                <div className="truncate text-[12px] text-muted">{serverMeta(row)}</div>
              </div>
              {row.transport === "http" ? (
                <Button size="sm" disabled={locked} onClick={() => void signIn(row)}>
                  {row.authed ? "Re-auth" : "Sign in"}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="danger"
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
  const parts = [row.transport === "http" ? "HTTP" : "Local"];
  if (row.template) parts.push(row.template);
  if (row.url) parts.push(row.url);
  else if (row.command) parts.push(row.command);
  return parts.join(" · ");
}
