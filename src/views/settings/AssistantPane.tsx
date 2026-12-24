import { useEffect, useState } from "react";
import { Button } from "../../components/Button";
import { Switch } from "../../components/ui/switch";
import { ASSISTANT_MODEL, assistantSizeLabel } from "../../lib/assistant";
import * as api from "../../lib/tauri";
import type { AssistantStatus, Model } from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Group, Line, Page } from "./SettingsChrome";

function modelStatusText(status: AssistantStatus | null, received: number): string {
  if (!status) return "Checking…";
  if (!status.platform_ok) return "This Mac cannot run it";
  if (status.model === "ready") return "Downloaded";
  if (status.model === "partial" || received > 0) {
    const total = status.total || ASSISTANT_MODEL.bytes;
    const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
    return `Downloading ${pct}%`;
  }
  return "Not downloaded";
}

export function AssistantPane() {
  const { setFlash } = useApp();
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [received, setReceived] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [models, setModels] = useState<Model[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api
      .assistantStatus()
      .then((next) => {
        setStatus(next);
        setReceived(next.received);
        setDownloading(next.model === "partial" && next.received > 0 && next.received < next.total);
      })
      .catch((error) => setFlash({ kind: "err", text: String(error) }));
    void api
      .runtimeCached()
      .then((runtime) => setModels(runtime?.models ?? []))
      .catch(() => setModels([]));
  }, [setFlash]);

  useEffect(() => {
    let stop: (() => void) | undefined;
    void api.onAssistantDownload((event) => {
      setReceived(event.received);
      setDownloading(!event.done);
      if (event.error) setFlash({ kind: "err", text: event.error });
      if (event.done && !event.error) {
        void api.assistantStatus().then(setStatus).catch(() => undefined);
      }
    }).then((unlisten) => {
      stop = unlisten;
    });
    return () => stop?.();
  }, [setFlash]);

  async function optIn(enabled: boolean) {
    setBusy(true);
    try {
      setStatus(await api.assistantSetOptIn(enabled));
    } catch (error) {
      setFlash({ kind: "err", text: String(error) });
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    setDownloading(true);
    try {
      await api.assistantDownload();
    } catch (error) {
      setDownloading(false);
      setFlash({ kind: "err", text: String(error) });
    }
  }

  const ready = status?.platform_ok && status.opted_in && status.model === "ready";

  return (
    <Page
      title="Assistant"
      text="A floating pill on this Mac. It listens until you close it or say goodbye, and it asks before it uses an app."
    >
      <Group title="On this Mac">
        <button
          type="button"
          disabled={busy || !status?.platform_ok}
          onClick={() => void optIn(!status?.opted_in)}
          className="flex w-full items-center gap-3 px-3.5 py-3 text-left disabled:opacity-50"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-[13px] font-medium text-ink">Turn on the assistant</span>
            <span className="mt-0.5 block text-[12px] leading-snug text-muted">
              {status?.platform_ok
                ? "Apple silicon and macOS 27 are required. Nothing runs until you also download the model."
                : "This computer cannot run the local model."}
            </span>
          </span>
          <Switch on={Boolean(status?.opted_in)} />
        </button>
        <Line label="Shortcut" value={status?.shortcut || "⌘⇧Space"} />
      </Group>

      <Group
        title="Local model"
        text="Skyfall’s Gemma model. About 3.0 GB. It stays on this Mac."
        action={
          <Button size="sm" variant="primary" disabled={!status?.platform_ok || downloading || status?.model === "ready"} onClick={() => void download()}>
            {status?.model === "ready" ? "Downloaded" : downloading ? "Downloading…" : "Download"}
          </Button>
        }
      >
        <Line label="File" value={ASSISTANT_MODEL.file} mono />
        <Line label="Size" value={assistantSizeLabel(ASSISTANT_MODEL.bytes)} />
        <Line label="Status" value={modelStatusText(status, received)} ok={status?.model === "ready"} />
      </Group>

      <Group title="Coding model" text="Used when the assistant needs to write a file or code. Computer control stays on the local model.">
        <label className="block px-3.5 py-3">
          <span className="sr-only">Coding model</span>
          <select
            className="w-full rounded-[8px] border border-line bg-inset px-2.5 py-2 text-[13px] text-ink"
            value={status?.coding_model ?? ""}
            disabled={!status}
            onChange={(event) => {
              const model = event.target.value;
              void api
                .assistantSetCodingModel(model)
                .then(setStatus)
                .catch((error) => setFlash({ kind: "err", text: String(error) }));
            }}
          >
            <option value="">Not chosen</option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name || model.id}
              </option>
            ))}
          </select>
        </label>
      </Group>

      <Group title="Pill">
        <div className="px-3.5 py-3">
          <Button size="sm" disabled={!ready} onClick={() => void api.assistantShow().catch((error) => setFlash({ kind: "err", text: String(error) }))}>
            Show the pill
          </Button>
          <p className="mt-2 mb-0 text-[12px] leading-relaxed text-muted">
            {ready
              ? "⌘⇧Space shows it from any app. It stays until you close it or say goodbye."
              : "Turn it on and finish the download. Then the shortcut starts working."}
          </p>
        </div>
      </Group>
    </Page>
  );
}
