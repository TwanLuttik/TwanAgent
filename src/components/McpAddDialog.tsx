import { useMemo, useState } from "react";
import { MCP_TEMPLATE_GROUPS, MCP_TEMPLATES, mcpHost, nextMcpName, type McpTemplate } from "../lib/mcp";
import * as api from "../lib/tauri";
import { Button } from "./Button";
import { McpMark } from "./McpMark";
import { Symbol } from "./Symbol";
import { Dialog, DialogDescription, DialogTitle, Segmented, fieldClass, searchFieldClass } from "./ui";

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
  const [query, setQuery] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const template = MCP_TEMPLATES.find((row) => row.id === templateId) ?? null;
  const groups = useMemo(() => filterTemplates(query), [query]);
  const showCustom = customMatches(query);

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
    <Dialog
      label="Add MCP server"
      onClose={onClose}
      width="lg"
      zClass="z-[80]"
      className="!p-0"
    >
      {step === "pick" ? (
        <>
          <div className="px-5 pt-5 pb-3">
            <DialogTitle>Add MCP server</DialogTitle>
            <DialogDescription>Templates sign in with the browser. Custom is a URL or a local command.</DialogDescription>
            <label className="relative mt-3 block">
              <Symbol name="magnifyingglass" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
              <input
                className={searchFieldClass}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search servers"
                aria-label="Search servers"
                autoFocus
              />
            </label>
          </div>
          <div className="max-h-[min(460px,calc(100dvh-13rem))] overflow-y-auto px-3 pb-3">
            {groups.length === 0 && !showCustom ? (
              <p className="m-0 px-2 py-8 text-center text-[13px] text-muted">No matching servers.</p>
            ) : (
              groups.map((group) => (
                <section key={group.group} className="pt-1">
                  <h3 className="m-0 px-2 pt-2 pb-1 text-[11px] font-medium text-muted">{group.group}</h3>
                  <div className="grid gap-0.5">
                    {group.rows.map((row) => (
                      <TemplateButton key={row.id} row={row} onClick={() => chooseTemplate(row.id)} />
                    ))}
                  </div>
                </section>
              ))
            )}
            {showCustom ? (
              <div className={groups.length ? "mt-2 border-t border-line/50 pt-2" : ""}>
                <button
                  type="button"
                  onClick={() => {
                    setError("");
                    setStep("custom");
                  }}
                  className="flex w-full items-center gap-3 rounded-[8px] px-2 py-2 text-left hover:bg-wash"
                >
                  <McpMark id="custom" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-medium text-ink">Custom</span>
                    <span className="block truncate text-[12px] text-muted">A URL or a local command</span>
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      {step === "template" && template ? (
        <div className="grid gap-3 px-5 pt-5">
          <div className="flex items-start gap-3">
            <McpMark id={template.id} />
            <div className="min-w-0">
              <DialogTitle>{template.label}</DialogTitle>
              <DialogDescription>
                {template.blurb}. Two accounts are two rows. Pick a name that is not already saved.
              </DialogDescription>
            </div>
          </div>
          <label className="grid gap-1 text-[12px] text-muted">
            Name
            <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} autoFocus />
          </label>
          <p className="m-0 truncate text-[12px] text-muted">{template.url}</p>
        </div>
      ) : null}

      {step === "custom" ? (
        <div className="grid gap-3 px-5 pt-5">
          <div className="flex items-center gap-3">
            <McpMark id="custom" />
            <DialogTitle>Custom server</DialogTitle>
          </div>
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

      {error ? <p className="m-0 px-5 text-[12px] text-err">{error}</p> : null}
      <div className={`flex justify-end gap-2 px-5 pt-3 pb-5 ${step === "pick" ? "border-t border-line/50" : ""}`}>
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

function TemplateButton({ row, onClick }: { row: McpTemplate; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 rounded-[8px] px-2 py-2 text-left hover:bg-wash">
      <McpMark id={row.id} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-[13px] font-medium text-ink">{row.label}</span>
          <span className="truncate text-[11px] text-muted/80">{mcpHost(row.url)}</span>
        </span>
        <span className="block truncate text-[12px] text-muted">{row.blurb}</span>
      </span>
    </button>
  );
}

function filterTemplates(query: string): { group: (typeof MCP_TEMPLATE_GROUPS)[number]; rows: McpTemplate[] }[] {
  const q = query.trim().toLowerCase();
  const out: { group: (typeof MCP_TEMPLATE_GROUPS)[number]; rows: McpTemplate[] }[] = [];
  for (const group of MCP_TEMPLATE_GROUPS) {
    const rows = MCP_TEMPLATES.filter((row) => {
      if (row.group !== group) return false;
      if (!q) return true;
      return [row.label, row.blurb, row.url, row.id, row.group].some((part) => part.toLowerCase().includes(q));
    });
    if (rows.length) out.push({ group, rows });
  }
  return out;
}

function customMatches(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return ["custom", "url", "local", "command", "stdio", "http"].some((word) => word.includes(q));
}
