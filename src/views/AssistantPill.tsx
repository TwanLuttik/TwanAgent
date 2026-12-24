import { LogicalPosition, LogicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { ASSISTANT_CHAT_ID, assistantSizeLabel, onChoice, onUtterance, remembered, watchSpeech, type AssistantMessage, type AssistantPhase, type Grants, type SpeechWatch } from "../lib/assistant";
import { meterLevel, micAudioConstraints, loadMicDevice, preferredRecorderMime } from "../lib/speech";
import * as api from "../lib/tauri";

const SILENCE = { speaking: false, voicedAt: null, quietSince: null };

function grantsFrom(rows: Record<string, string>): Grants {
  const grants: Grants = {};
  for (const [app, mode] of Object.entries(rows)) {
    if (mode === "always") grants[app] = "always";
  }
  return grants;
}

function lastReply(messages: AssistantMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i];
    if (row?.role === "assistant" && row.text.trim()) return row.text;
  }
  return "Listening.";
}

async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function AssistantPill() {
  const [phase, setPhase] = useState<AssistantPhase>({ name: "listen" });
  const [grants, setGrants] = useState<Grants>({});
  const [ready, setReady] = useState(false);
  const [note, setNote] = useState("Checking this Mac…");
  const [draft, setDraft] = useState("");
  const [codingModel, setCodingModel] = useState("");
  const [reply, setReply] = useState("Listening.");
  const [shellCommand, setShellCommand] = useState("");
  const messages = useRef<AssistantMessage[]>([]);
  const phaseRef = useRef(phase);
  const grantsRef = useRef(grants);
  const codingRef = useRef("");
  const listenGen = useRef(0);
  const frame = useRef<HTMLDivElement>(null);
  phaseRef.current = phase;
  grantsRef.current = grants;
  codingRef.current = codingModel;

  useEffect(() => {
    document.documentElement.dataset.assistantWindow = "1";
    return () => {
      delete document.documentElement.dataset.assistantWindow;
    };
  }, []);

  useEffect(() => {
    void api.assistantStatus().then((status) => {
      setGrants(grantsFrom(status.grants));
      setCodingModel(status.coding_model);
      if (!status.platform_ok) {
        setNote("This assistant only runs on Apple silicon with macOS 27.");
        return;
      }
      if (!status.opted_in) {
        setNote("Turn the assistant on in Settings.");
        return;
      }
      if (status.model !== "ready") {
        setNote(`Download the local model in Settings (${assistantSizeLabel(status.total)}).`);
        return;
      }
      setReady(true);
      setNote("");
    }).catch((error) => setNote(String(error)));
    void api.assistantMessages().then((rows) => {
      messages.current = rows;
      setReply(lastReply(rows));
    }).catch(() => undefined);
  }, []);

  async function persist(row: AssistantMessage | undefined) {
    if (!row) return;
    messages.current = remembered(messages.current, row);
    await api.assistantAppend(row).catch(() => undefined);
  }

  async function runCode(text: string, project: string | null) {
    const request = text.trim();
    const model = codingRef.current.trim();
    if (!model) {
      const missing: AssistantMessage = {
        id: `missing-${Date.now()}`,
        role: "assistant",
        text: "Pick a coding model in Settings first.",
        at: Date.now(),
      };
      await persist(missing);
      setReply(missing.text);
      setPhase({ name: "listen" });
      return;
    }
    let workspace = "";
    if (project) {
      const projects = await api.listProjects().catch(() => []);
      workspace = projects.find((row) => row.name.toLowerCase() === project.toLowerCase())?.path ?? "";
      if (!workspace) {
        const missing: AssistantMessage = {
          id: `project-${Date.now()}`,
          role: "assistant",
          text: `I can't find a project named ${project}.`,
          at: Date.now(),
        };
        await persist(missing);
        setReply(missing.text);
        setPhase({ name: "listen" });
        return;
      }
    } else {
      workspace = await api.assistantWorkspace();
    }
    const history = messages.current.map((row) => ({ role: row.role, content: row.text }));
    setReply(project ? `Writing that in ${project}.` : "Writing that in the assistant folder.");
    await api.localTurnStart({
      workspace,
      conversationId: ASSISTANT_CHAT_ID,
      messages: history,
      model,
      permission: project ? "ask" : "approve-all",
      allowSpawn: false,
      system: `You are the coding model for the TwanAgent assistant. The request is: ${request} Write files only in this folder. Do not enter plan mode. Finish with one short sentence.`,
    });
  }

  async function apply(
    result: ReturnType<typeof onUtterance> | ReturnType<typeof onChoice>,
    user?: AssistantMessage | null,
  ) {
    const previous = grantsRef.current;
    setPhase(result.phase);
    setGrants(result.grants);
    grantsRef.current = result.grants;
    if (result.phase.name === "ask") setReply(result.phase.prompt);
    for (const [app, mode] of Object.entries(result.grants)) {
      if (previous[app] !== mode) void api.assistantSetGrant(app, mode);
    }
    if (user) await persist(user);
    if (result.assistant) {
      await persist(result.assistant);
      setReply(result.assistant.text);
    }
    if (result.effect.type === "hide") {
      await api.assistantHide();
      return;
    }
    if (result.effect.type === "control") {
      try {
        const text = await api.assistantControl(result.effect.step);
        setReply(text);
        await persist({ id: `did-${Date.now()}`, role: "assistant", text, at: Date.now() });
      } catch (error) {
        const text = String(error);
        setReply(text);
        setPhase({ name: "listen" });
      }
      return;
    }
    if (result.effect.type === "open_app") {
      try {
        await api.assistantOpenApp(result.effect.app);
      } catch (error) {
        const text = String(error);
        setReply(text);
        setPhase({ name: "listen" });
      }
      return;
    }
    if (result.effect.type === "code") {
      await runCode(result.effect.text, result.effect.project);
    }
  }

  async function take(text: string) {
    const now = Date.now();
    const result = onUtterance({
      phase: phaseRef.current,
      text,
      grants: grantsRef.current,
      id: `u-${now}`,
      now,
    });
    const user = result.user;
    await apply(result, user);
  }

  useEffect(() => {
    let stop: (() => void) | undefined;
    void api.onLocalTurn((event) => {
      if (event.stream_id !== ASSISTANT_CHAT_ID) return;
      if (event.kind === "shell" && event.text) {
        setShellCommand(event.text);
        setReply(event.text);
        return;
      }
      if (event.kind === "plan") {
        void api.localTurnPlan(ASSISTANT_CHAT_ID, "decline");
        return;
      }
      if (event.kind === "delta" && event.text) {
        setReply((current) => (current.startsWith("Writing") ? event.text ?? "" : `${current}${event.text}`));
        return;
      }
      if (event.kind === "error" && event.text) {
        setReply(event.text);
        setPhase({ name: "listen" });
        return;
      }
      if (event.kind === "idle") {
        setReply((current) => {
          const text = current.trim() || "Done.";
          const row: AssistantMessage = { id: `a-${Date.now()}`, role: "assistant", text, at: Date.now() };
          messages.current = remembered(messages.current, row);
          void api.assistantAppend(row).catch(() => undefined);
          setPhase({ name: "listen" });
          return text;
        });
      }
    }).then((unlisten) => {
      stop = unlisten;
    });
    return () => stop?.();
  }, []);

  const takeRef = useRef(take);
  takeRef.current = take;

  useEffect(() => {
    if (!ready || (phase.name !== "listen" && phase.name !== "ask")) return;
    const gen = listenGen.current + 1;
    listenGen.current = gen;
    let closed = false;
    let submit = true;
    let stream: MediaStream | null = null;
    let audio: AudioContext | null = null;
    let recorder: MediaRecorder | null = null;
    const chunks: Blob[] = [];
    let watch: SpeechWatch = SILENCE;
    let timer = 0;

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: micAudioConstraints(loadMicDevice()) });
      } catch {
        return;
      }
      if (closed || gen !== listenGen.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const AudioCtx = window.AudioContext;
      audio = new AudioCtx();
      const source = audio.createMediaStreamSource(stream);
      const analyser = audio.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const mime = preferredRecorderMime((kind) => MediaRecorder.isTypeSupported(kind));
      recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.start();
      timer = window.setInterval(() => {
        if (!analyser) return;
        analyser.getFloatTimeDomainData(samples);
        const next = watchSpeech(watch, meterLevel(samples), performance.now());
        watch = next.state;
        if (!next.ended || !recorder || recorder.state !== "recording") return;
        recorder.stop();
      }, 80);
      recorder.onstop = () => {
        window.clearInterval(timer);
        const blob = new Blob(chunks, { type: recorder?.mimeType || "audio/wav" });
        stream?.getTracks().forEach((track) => track.stop());
        void audio?.close();
        if (!submit || closed || gen !== listenGen.current || blob.size < 800) return;
        const filename = blob.type.includes("ogg") ? "speech.ogg" : blob.type.includes("mp4") ? "speech.m4a" : "speech.wav";
        void blobBase64(blob)
          .then((encoded) => api.transcribe(encoded, filename))
          .then((text) => {
            if (text.trim() && gen === listenGen.current) return takeRef.current(text);
            return undefined;
          })
          .catch((error) => setReply(String(error)));
      };
    })();

    return () => {
      closed = true;
      submit = false;
      window.clearInterval(timer);
      if (recorder && recorder.state === "recording") recorder.stop();
      stream?.getTracks().forEach((track) => track.stop());
      void audio?.close();
    };
    // take is recreated each render; the generation guard keeps one listener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, phase.name]);

  const asking = phase.name === "ask";

  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const next = Math.ceil(node.getBoundingClientRect().height);
    if (next < 72) return;
    const win = getCurrentWindow();
    void (async () => {
      const factor = await win.scaleFactor();
      const pos = await win.outerPosition();
      const size = await win.outerSize();
      const current = size.height / factor;
      if (Math.abs(current - next) < 2) return;
      await win.setSize(new LogicalSize(380, next));
      await win.setPosition(new LogicalPosition(pos.x / factor, pos.y / factor + (current - next)));
    })().catch(() => undefined);
  }, [note, reply, asking, shellCommand, ready]);

  return (
    <div ref={frame} className="p-2">
      <section className="rounded-[22px] border border-white/10 bg-panel px-3.5 py-3 text-ink shadow-[0_10px_28px_rgb(0_0_0/0.28)]">
        <div data-tauri-drag-region className="flex items-center gap-2">
          <span className={`size-1.5 rounded-full ${ready && phase.name === "listen" ? "bg-ok" : "bg-muted"}`} />
          <span data-tauri-drag-region className="min-w-0 flex-1 truncate text-[11px] font-medium tracking-wide text-muted">
            {ready ? (phase.name === "listen" ? "Listening" : "Assistant") : "Assistant"}
          </span>
          <button
            type="button"
            aria-label="Close assistant"
            className="rounded-full px-2 py-0.5 text-[12px] text-muted hover:bg-wash hover:text-ink"
            onClick={() => void api.assistantHide()}
          >
            Close
          </button>
        </div>
        <p className="mt-2 mb-0 line-clamp-4 text-[14px] leading-snug text-ink">{note || reply}</p>
        {shellCommand ? (
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              className="rounded-full bg-accent px-3 py-1 text-[12px] text-on-accent"
              onClick={() => {
                setShellCommand("");
                setPhase({ name: "listen" });
                void api.localTurnShell(ASSISTANT_CHAT_ID, shellCommand, true);
              }}
            >
              Allow
            </button>
            <button
              type="button"
              className="rounded-full bg-wash px-3 py-1 text-[12px] text-ink"
              onClick={() => {
                setShellCommand("");
                setPhase({ name: "listen" });
                void api.localTurnShell(ASSISTANT_CHAT_ID, shellCommand, false);
              }}
            >
              Skip
            </button>
          </div>
        ) : null}
        {asking ? (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(["once", "always", "show"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className="rounded-full bg-wash px-3 py-1 text-[12px] text-ink hover:bg-wash-strong"
                onClick={() => {
                  const now = Date.now();
                  void apply(onChoice(phase, choice, grants, `c-${now}`, now));
                }}
              >
                {choice === "once" ? "Allow once" : choice === "always" ? "Always allow" : "Just show me"}
              </button>
            ))}
          </div>
        ) : null}
        {ready ? (
          <form
            className="mt-2"
            onSubmit={(event) => {
              event.preventDefault();
              const text = draft;
              setDraft("");
              void take(text);
            }}
          >
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Say something, or type"
              aria-label="Assistant request"
              className="w-full rounded-full border border-line/60 bg-inset px-3 py-1.5 text-[13px] text-ink outline-none placeholder:text-muted"
            />
          </form>
        ) : null}
      </section>
    </div>
  );
}
