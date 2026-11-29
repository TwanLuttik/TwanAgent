import { useState } from "react";
import { createPortal } from "react-dom";
import { MCP_TEMPLATES, nextMcpName } from "../lib/mcp";
import * as api from "../lib/tauri";
import { Button } from "./Button";
import { fieldClass } from "../views/settings/SettingsChrome";

export function McpAddDialog({
  taken,
  onClose,
  onSaved,
}: {
  taken: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [step, setStep] = useState<"pick" | "template" | "custom">("pick");
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const template = MCP_TEMPLATES.find((row) => row.id === templateId) ?? null;

  function chooseTemplate(id: string) {
    setTemplateId(id);
    setName(nextMcpName(id, taken));
    setError("");
    setStep("template");
  }

  async function save(input: {
    name: string;
    transport: "http" | "stdio";
    url: string;
    command: string;
    args: string[];
    template: string;
  }) {
    setSaving(true);
    setError("");
    try {
      await api.mcpAdd(input);
      onSaved();
    } catch (err) {
      setError(String(err));
      setSaving(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/45" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-label="Add MCP server"
        className="grid w-[420px] max-w-[calc(100%-2rem)] gap-4 rounded-xl border border-line bg-canvas p-4 shadow-card"
        onMouseDown={(event) => event.stopPropagation()}
      >
        {step === "pick" ? (
          <>
            <div>
              <h2 className="m-0 text-[16px] font-semibold text-ink">Add MCP server</h2>
              <p className="mt-1 mb-0 text-[12px] text-muted">Templates sign in with the browser. Custom is a URL or a local command.</p>
            </div>
            <div className="grid gap-1.5">
              {MCP_TEMPLATES.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => chooseTemplate(row.id)}
                  className="rounded-lg px-3 py-2 text-left hover:bg-wash"
                >
                  <span className="block text-[13px] font-medium text-ink">{row.label}</span>
                  <span className="block truncate text-[12px] text-muted">{row.url}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  setError("");
                  setStep("custom");
                }}
                className="rounded-lg px-3 py-2 text-left text-[13px] font-medium text-ink hover:bg-wash"
              >
                Custom
              </button>
            </div>
          </>
        ) : null}

        {step === "template" && template ? (
          <>
            <div>
              <h2 className="m-0 text-[16px] font-semibold text-ink">{template.label}</h2>
              <p className="mt-1 mb-0 text-[12px] text-muted">Two accounts are two rows. Pick a name that is not already saved.</p>
            </div>
            <label className="grid gap-1 text-[12px] text-muted">
              Name
              <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
            </label>
            <p className="m-0 truncate text-[12px] text-muted">{template.url}</p>
          </>
        ) : null}

        {step === "custom" ? (
          <>
            <h2 className="m-0 text-[16px] font-semibold text-ink">Custom server</h2>
            <label className="grid gap-1 text-[12px] text-muted">
              Name
              <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
            </label>
            <div className="flex gap-1">
              {(["http", "stdio"] as const).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTransport(id)}
                  className={`rounded-md px-2.5 py-1 text-[12px] ${transport === id ? "bg-wash-strong text-ink" : "text-muted hover:bg-wash"}`}
                >
                  {id === "http" ? "HTTP" : "Local"}
                </button>
              ))}
            </div>
            {transport === "http" ? (
              <label className="grid gap-1 text-[12px] text-muted">
                URL
                <input className={fieldClass} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://" />
              </label>
            ) : (
              <>
                <label className="grid gap-1 text-[12px] text-muted">
                  Command
                  <input className={fieldClass} value={command} onChange={(event) => setCommand(event.target.value)} placeholder="npx" />
                </label>
                <label className="grid gap-1 text-[12px] text-muted">
                  Args
                  <input className={fieldClass} value={args} onChange={(event) => setArgs(event.target.value)} placeholder="-y some-server" />
                </label>
              </>
            )}
          </>
        ) : null}

        {error ? <p className="m-0 text-[12px] text-err">{error}</p> : null}
        <div className="flex justify-end gap-2">
          {step === "pick" ? (
            <Button size="sm" onClick={onClose}>
              Cancel
            </Button>
          ) : (
            <Button size="sm" disabled={saving} onClick={() => setStep("pick")}>
              Back
            </Button>
          )}
          {step === "template" && template ? (
            <Button
              size="sm"
              variant="primary"
              disabled={saving || !name.trim()}
              onClick={() =>
                void save({
                  name: name.trim(),
                  transport: "http",
                  url: template.url,
                  command: "",
                  args: [],
                  template: template.id,
                })
              }
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          ) : null}
          {step === "custom" ? (
            <Button
              size="sm"
              variant="primary"
              disabled={saving || !name.trim()}
              onClick={() =>
                void save({
                  name: name.trim(),
                  transport,
                  url: transport === "http" ? url.trim() : "",
                  command: transport === "stdio" ? command.trim() : "",
                  args: transport === "stdio" ? args.trim().split(/\s+/).filter(Boolean) : [],
                  template: "",
                })
              }
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
