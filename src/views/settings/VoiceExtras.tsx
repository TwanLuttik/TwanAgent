import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button } from "../../components/Button";
import { FileTranscripts } from "../../components/composer/DictationBar";
import { useInnerEscape } from "../../components/ui/dialog";
import { isMacOS } from "../../components/WindowButtons";
import { transcribeFile, useFileTranscripts } from "../../hooks/useFileTranscripts";
import { saveSpeechOption, saveVoicePrefs, type SpeechState } from "../../hooks/useSpeech";
import { cn } from "../../lib/cn";
import { DEFAULT_DICTATION_SHORTCUT, dictationHotkeyLabel, recordShortcut, sameShortcut } from "../../lib/hotkeys";
import { formatRelativeAge } from "../../lib/relative-time";
import type { VoicePrefs } from "../../lib/speech";
import { RECORDING_EXTENSIONS } from "../../lib/speech-stream";
import * as api from "../../lib/tauri";
import { useApp } from "../../state/app-state";
import { Block, detailClass, Empty, flatAreaClass, Group, labelClass, Row, Toggle } from "./SettingsChrome";
import { CopyAction, hoverActions, RowAction, Tag, thisComputer } from "./SettingsList";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function useFail() {
  const { setFlash } = useApp();
  return useCallback((err: unknown) => setFlash({ kind: "err", text: errorText(err) }), [setFlash]);
}

type Flag = { [K in keyof VoicePrefs]: VoicePrefs[K] extends boolean ? K : never }[keyof VoicePrefs];

export function PrefToggle({ prefs, flag, title, text }: { prefs: VoicePrefs; flag: Flag; title: string; text: string }) {
  return <Toggle title={title} text={text} checked={prefs[flag]} onChange={(on) => saveVoicePrefs({ [flag]: on })} />;
}

/** A text setting saved when the field loses focus. */
export function SavedText({
  option,
  saved,
  title,
  text,
  placeholder,
  maxLength,
}: {
  option: "vocabulary" | "replacements";
  saved: string;
  title: string;
  text: string;
  placeholder: string;
  maxLength: number;
}) {
  const fail = useFail();
  const [draft, setDraft] = useState(saved);
  const pending = useRef<string | null>(null);
  useEffect(() => {
    if (pending.current == null) setDraft(saved);
  }, [saved]);
  const commit = useCallback(() => {
    if (pending.current == null) return;
    const value = pending.current.trim();
    pending.current = null;
    void saveSpeechOption({ [option]: value }).catch(fail);
  }, [fail, option]);
  // Closing Settings unmounts the field without a blur.
  useEffect(() => commit, [commit]);
  return (
    <Block className="py-2.5">
      <label htmlFor={`voice-${option}`} className={cn("block", labelClass)}>
        {title}
      </label>
      <p className={cn("mb-2", detailClass)}>{text}</p>
      <textarea
        id={`voice-${option}`}
        rows={2}
        maxLength={maxLength}
        spellCheck={false}
        value={draft}
        placeholder={placeholder}
        onChange={(event) => {
          pending.current = event.target.value;
          setDraft(event.target.value);
        }}
        onBlur={commit}
        className={cn(flatAreaClass, "min-h-14")}
      />
    </Block>
  );
}

export function ShortcutPicker({ prefs }: { prefs: VoicePrefs }) {
  const ref = useRef<HTMLDivElement>(null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState("");
  const mac = isMacOS();
  const stop = useCallback(() => {
    setListening(false);
    setError("");
  }, []);
  useInnerEscape(ref, listening, stop);
  useEffect(() => {
    if (!listening) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (["Meta", "Control", "Alt", "Shift", "CapsLock"].includes(event.key) || event.repeat) return;
      const got = recordShortcut(event, mac);
      if ("error" in got) return setError(got.error);
      saveVoicePrefs({ keys: got.shortcut });
      stop();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, mac, stop]);
  return (
    <div ref={ref}>
      <Row title="Shortcut" text={error || (listening ? "Press the new keys, or Esc to keep the old ones." : undefined)}>
        {!listening && !sameShortcut(prefs.keys, DEFAULT_DICTATION_SHORTCUT) ? (
          <Button size="sm" variant="toolbar" className="h-7" onClick={() => saveVoicePrefs({ keys: DEFAULT_DICTATION_SHORTCUT })}>
            Reset
          </Button>
        ) : null}
        <Button size="sm" aria-label="Change dictation shortcut" onClick={() => (listening ? stop() : setListening(true))} onBlur={stop}>
          {listening ? "Press keys…" : dictationHotkeyLabel(mac, prefs.keys)}
        </Button>
      </Row>
    </div>
  );
}

export function CleanupSettings({ speech }: { speech: SpeechState }) {
  const { prefs } = speech;
  return (
    <Group title="Text cleanup">
      <PrefToggle prefs={prefs} flag="techWords" title="Fix tech spellings" text="Writes “github” as “GitHub” and “index dot ts” as “index.ts”." />
      <PrefToggle prefs={prefs} flag="spokenFormatting" title="Spoken line breaks" text="Say “new line” or “new paragraph” to break the line." />
      <PrefToggle prefs={prefs} flag="removeFillers" title="Remove filler words" text="Drops sounds like “um” and “uh”." />
      <SavedText
        option="replacements"
        saved={speech.replacements}
        title="Replacements"
        text="One per line, as heard = written."
        placeholder={"tory = Tauri\nmy email = dev@example.com"}
        maxLength={4000}
      />
      <PrefToggle
        prefs={prefs}
        flag="rewrite"
        title="Rewrite with AI"
        text="Turns longer dictations into a tidy prompt. The text, not the audio, goes to the chat's model provider. If that fails, your words stay as spoken."
      />
    </Group>
  );
}

const SETTINGS_OWNER = "voice-settings";

export function RecordingSettings({ speech, ready }: { speech: SpeechState; ready: boolean }) {
  const fail = useFail();
  const jobs = useFileTranscripts(SETTINGS_OWNER);
  const [result, setResult] = useState<{ name: string; text: string } | null>(null);
  const pick = async () => {
    const path = await open({ multiple: false, title: "Transcribe a recording", filters: [{ name: "Audio and video", extensions: RECORDING_EXTENSIONS }] });
    if (typeof path !== "string" || !path) return;
    setResult(null);
    const text = await transcribeFile(path, SETTINGS_OWNER);
    if (text != null) setResult({ name: path.split(/[\\/]/).pop() || path, text });
  };
  return (
    <Group title="Recordings and meetings">
      <PrefToggle prefs={speech.prefs} flag="transcribeDrops" title="Transcribe dropped recordings" text="Dropping an audio or video file into a chat attaches its transcript." />
      <Row title="Transcribe a file" text={ready ? "Audio or video of any length." : "Download a voice model first."}>
        <Button size="sm" disabled={!ready || jobs.length > 0} onClick={() => void pick().catch(fail)}>
          Choose file
        </Button>
      </Row>
      <FileTranscripts owner={SETTINGS_OWNER} className="px-3.5 pb-2" />
      {result ? (
        <Block>
          <div className="rounded-[12px] bg-ink/[0.03] p-3">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{result.name}</span>
              {result.text ? <CopyAction text={result.text} label="Copy transcript" /> : null}
              <RowAction icon="xmark" label="Close transcript" onClick={() => setResult(null)} />
            </div>
            <p className="m-0 max-h-64 overflow-y-auto text-[13px] leading-relaxed whitespace-pre-wrap text-ink select-text">
              {result.text || "No speech found in this file."}
            </p>
          </div>
        </Block>
      ) : null}
      <HexMeetings />
    </Group>
  );
}

type Hex = { phase: "looking" } | { phase: "missing" } | { phase: "found"; command: string } | { phase: "added" };

const isHexServer = (row: api.McpCatalogRow) => row.transport === "stdio" && (row.name === "hex" || /hex(\.com|\.exe)?$/i.test(row.command));

function HexMeetings() {
  const fail = useFail();
  const [hex, setHex] = useState<Hex>({ phase: "looking" });
  const [adding, setAdding] = useState(false);
  const look = useCallback(async () => {
    const [command, servers] = await Promise.all([api.speechFindHex().catch(() => null), api.mcpCatalog("").catch(() => [])]);
    setHex(servers.some(isHexServer) ? { phase: "added" } : command ? { phase: "found", command } : { phase: "missing" });
  }, []);
  useEffect(() => {
    void look();
    const again = () => void look();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [look]);
  const add = (command: string) => {
    setAdding(true);
    api
      .mcpAdd({ name: "hex", transport: "stdio", url: "", command, args: ["mcp"], template: "" })
      .then(() => setHex({ phase: "added" }), fail)
      .finally(() => setAdding(false));
  };
  return (
    <Row
      title="Meetings from Hex"
      text={
        hex.phase === "added"
          ? "Chats can read and search the meetings Hex recorded. Manage it under MCP."
          : hex.phase === "found"
            ? "Add Hex as a local MCP server, so chats can read and search your meeting transcripts."
            : "Install the Hex app to record meetings and share their transcripts with your chats."
      }
    >
      {hex.phase === "added" ? <Tag tone="ok">Connected</Tag> : null}
      {hex.phase === "found" ? (
        <Button size="sm" disabled={adding} onClick={() => add(hex.command)}>
          Connect
        </Button>
      ) : null}
      {hex.phase === "missing" ? (
        <Button size="sm" onClick={() => void api.openUrl("https://anoma.ly/hex/").catch(fail)}>
          Get Hex
        </Button>
      ) : null}
    </Row>
  );
}

export function HistorySettings({ prefs }: { prefs: VoicePrefs }) {
  const fail = useFail();
  const [rows, setRows] = useState<api.DictationRow[]>([]);
  const [all, setAll] = useState(false);
  const load = useCallback(() => api.speechHistory().then(setRows, () => setRows([])), []);
  useEffect(() => {
    void load();
  }, [load]);
  const remove = (id?: number) => void api.speechHistoryRemove(id).then(load).catch(fail);
  return (
    <Group
      title="History"
      action={
        rows.length ? (
          <Button size="sm" variant="toolbar" className="h-7" onClick={() => remove()}>
            Clear all
          </Button>
        ) : undefined
      }
    >
      <PrefToggle prefs={prefs} flag="history" title="Keep recent dictations" text={`Saved on ${thisComputer()} for 7 days. Right-click the mic to reuse one.`} />
      {!rows.length && prefs.history ? <Empty>Nothing dictated yet.</Empty> : null}
      {(all ? rows : rows.slice(0, 5)).map((row) => (
        <div key={row.id} className="group/row flex items-start gap-2 px-3.5 py-2">
          <div className="min-w-0 flex-1">
            <p className="m-0 line-clamp-4 text-[13px] leading-relaxed whitespace-pre-wrap text-ink select-text" title={row.raw !== row.text ? `Heard: ${row.raw}` : row.text}>
              {row.text}
            </p>
            <p className={cn("m-0", detailClass)}>{formatRelativeAge(new Date(row.created_ms).toISOString())}</p>
          </div>
          <CopyAction text={row.text} label="Copy text" className={hoverActions} />
          <RowAction icon="trash" label="Delete dictation" danger className={hoverActions} onClick={() => remove(row.id)} />
        </div>
      ))}
      {!all && rows.length > 5 ? (
        <Block>
          <Button size="sm" variant="toolbar" className="h-7" onClick={() => setAll(true)}>
            Show all {rows.length}
          </Button>
        </Block>
      ) : null}
    </Group>
  );
}
