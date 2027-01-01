import { openMicCapture, pushVoiceTrace } from "./mic-capture.ts";
import { encodeWav, micAudioConstraints } from "./speech.ts";
import { downsample, hasSound, joinChunks, loudness, micErrorText, PcmStream, SilenceWatch, SPEECH_RATE } from "./voice-audio.ts";

export type VoiceClip = { samples: Float32Array; rate: number; ms: number; sound: boolean; wav: Blob };

export type VoiceRecording = {
  startedAt: number;
  trace: Float32Array;
  written: { current: number };
  /** Name of the microphone in use. */
  device: string;
  /** Ends the recording and returns it. */
  stop: () => VoiceClip;
  cancel: () => void;
};

export type RecordOptions = {
  deviceId: string;
  clean: boolean;
  /** End after this much quiet. 0 never does. */
  autoStopMs?: number;
  maxMs: number;
  /** The recording should end: a pause, the time limit, or an unplugged microphone. */
  onEnd: (why: "pause" | "limit" | "lost") => void;
  /** Receives 16 kHz audio while recording. Not called when the microphone runs slower than that. */
  onAudio?: (samples: Float32Array) => void;
};

async function openStream(deviceId: string, clean: boolean): Promise<MediaStream> {
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!media?.getUserMedia) throw new Error("This window cannot use the microphone.");
  try {
    return await media.getUserMedia({ audio: micAudioConstraints(deviceId, clean) });
  } catch (err) {
    if (!deviceId || (err as { name?: string })?.name === "NotAllowedError") throw new Error(micErrorText(err));
  }
  // The chosen microphone is gone. The default one still works.
  try {
    return await media.getUserMedia({ audio: micAudioConstraints("", clean) });
  } catch (err) {
    throw new Error(micErrorText(err));
  }
}

export async function startVoiceRecording(options: RecordOptions): Promise<VoiceRecording> {
  const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) throw new Error("Could not open the microphone.");
  const stream = await openStream(options.deviceId, options.clean);
  const release = () => stream.getTracks().forEach((track) => track.stop());
  let ctx: AudioContext;
  try {
    ctx = new AudioCtx();
  } catch {
    release();
    throw new Error("Could not open the microphone.");
  }
  const rate = ctx.sampleRate || 48_000;
  const chunks: Float32Array[] = [];
  const trace = new Float32Array(160);
  const written = { current: 0 };
  const watch = new SilenceWatch(options.autoStopMs ?? 0);
  const live = options.onAudio && rate >= SPEECH_RATE ? new PcmStream(rate, options.onAudio) : null;
  let length = 0;
  let open = true;
  let ended = false;
  const end = (why: "pause" | "limit" | "lost") => {
    if (ended || !open) return;
    ended = true;
    queueMicrotask(() => {
      if (open) options.onEnd(why);
    });
  };

  let capture;
  try {
    capture = await openMicCapture(
      ctx,
      stream,
      (samples) => {
        if (!open) return;
        chunks.push(samples);
        length += samples.length;
        live?.push(samples);
        const ms = (samples.length / rate) * 1000;
        if (watch.push(loudness(samples), ms)) end("pause");
        if ((length / rate) * 1000 >= options.maxMs) end("limit");
      },
      (level) => {
        written.current = pushVoiceTrace(trace, written.current, level);
      },
    );
  } catch {
    release();
    void ctx.close().catch(() => undefined);
    throw new Error("Could not open the microphone.");
  }

  const track = stream.getAudioTracks()[0];
  track?.addEventListener("ended", () => end("lost"));
  // Covers a stream that stops delivering samples.
  const timer = window.setTimeout(() => end("limit"), options.maxMs + 2000);

  const cancel = () => {
    if (!open) return;
    open = false;
    window.clearTimeout(timer);
    capture.stop();
    release();
    if (ctx.state !== "closed") void ctx.close().catch(() => undefined);
  };

  return {
    startedAt: Date.now(),
    trace,
    written,
    device: track?.label ?? "",
    cancel,
    stop: () => {
      cancel();
      live?.flush();
      const raw = joinChunks(chunks);
      chunks.length = 0;
      const samples = downsample(raw, rate);
      const out = Math.min(rate, SPEECH_RATE);
      return { samples, rate: out, ms: (raw.length / rate) * 1000, sound: hasSound(samples, out), wav: encodeWav(samples, out) };
    },
  };
}
