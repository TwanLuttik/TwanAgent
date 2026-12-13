import { useState } from "react";
import { MCP_TEMPLATES, nextMcpName } from "../lib/mcp";
import * as api from "../lib/tauri";
import { Button } from "./Button";
import { Dialog, DialogDescription, DialogTitle, ListButton, Segmented, fieldClass } from "./ui";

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

  return (
    <Dialog label="Add MCP server" onClose={onClose} width="md" zClass="z-[80]" className="grid gap-4">
        {step === "pick" ? (
          <div className="grid gap-3">
            <div>
              <DialogTitle>Add MCP server</DialogTitle>
              <DialogDescription>Templates sign in with the browser. Custom is a URL or a local command.</DialogDescription>
            </div>
            <div className="grid gap-0.5">
              {MCP_TEMPLATES.map((row) => (
                <ListButton key={row.id} onClick={() => chooseTemplate(row.id)} className="block">
                  <span className="block text-[13px] font-medium text-ink">{row.label}</span>
                  <span className="block truncate text-[12px] font-normal text-muted">{row.url}</span>
                </ListButton>
              ))}
              <ListButton
                onClick={() => {
                  setError("");
                  setStep("custom");
                }}
              >
                Custom
              </ListButton>
            </div>
          </div>
        ) : null}

        {step === "template" && template ? (
          <div className="grid gap-3">
            <div>
              <DialogTitle>{template.label}</DialogTitle>
              <DialogDescription>Two accounts are two rows. Pick a name that is not already saved.</DialogDescription>
            </div>
            <label className="grid gap-1 text-[12px] text-muted">
              Name
              <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
            </label>
            <p className="m-0 truncate text-[12px] text-muted">{template.url}</p>
          </div>
        ) : null}

        {step === "custom" ? (
          <div className="grid gap-3">
            <DialogTitle>Custom server</DialogTitle>
            <label className="grid gap-1 text-[12px] text-muted">
              Name
              <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
            </label>
            <Segmented
              label="Transport"
              value={transport}
              options={[
                { id: "http", label: "HTTP" },
                { id: "stdio", label: "Local" },
              ]}
              onChange={setTransport}
            />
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
          </div>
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
    </Dialog>
  );
}
