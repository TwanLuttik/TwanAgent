import { useEffect, useRef, useState, type RefObject } from "react";
import type { useDictation } from "./useDictation";
import * as api from "../lib/tauri";

type Dictation = ReturnType<typeof useDictation>;

export type Annotation =
  | { phase: "idle" }
  | { phase: "capturing" }
  | { phase: "drawing"; src: string }
  | { phase: "finishing"; src: string; file: File };

const IDLE: Annotation = { phase: "idle" };

function pickImage(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    input.onchange = () => {
      const file = input.files?.[0];
      resolve(file ? URL.createObjectURL(file) : null);
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Takes a screenshot, records while the user draws on it, then attaches both. */
export function useAnnotation({
  dictation,
  hosted,
  owner,
  mac,
  onCheck,
  onAttach,
  onError,
}: {
  dictation: Dictation;
  /** Shared with `useDictation`. */
  hosted: RefObject<boolean>;
  owner: string;
  mac: boolean;
  onCheck?: () => Promise<boolean>;
  onAttach?: (file: File) => void;
  onError?: (message: string) => void;
}) {
  const [state, setState] = useState<Annotation>(IDLE);
  const latest = useRef({ dictation, owner, onAttach, state });
  latest.current = { dictation, owner, onAttach, state };
  const from = useRef(owner);

  const close = () => {
    const now = latest.current.state;
    if ("src" in now && now.src.startsWith("blob:")) URL.revokeObjectURL(now.src);
    latest.current.state = IDLE;
    hosted.current = false;
    setState(IDLE);
  };

  const open = async () => {
    if (latest.current.state.phase !== "idle" || latest.current.dictation.phase !== "idle") return;
    from.current = latest.current.owner;
    latest.current.state = { phase: "capturing" };
    setState(latest.current.state);
    try {
      if (onCheck && !(await onCheck())) return close();
      const src = mac ? await api.speechScreenshot() : await pickImage();
      if (!src || latest.current.owner !== from.current) return close();
      hosted.current = true;
      latest.current.state = { phase: "drawing", src };
      setState(latest.current.state);
    } catch (err) {
      close();
      onError?.(err instanceof Error ? err.message : String(err));
    }
  };

  const cancel = () => {
    latest.current.dictation.cancel();
    close();
  };

  const done = (file: File) => {
    const now = latest.current.state;
    if (now.phase !== "drawing") return;
    latest.current.state = { phase: "finishing", src: now.src, file };
    setState(latest.current.state);
    latest.current.dictation.finish();
  };

  const drawing = state.phase === "drawing";
  useEffect(() => {
    if (drawing) void latest.current.dictation.start();
  }, [drawing]);

  // The image goes in after the words, so neither overwrites the other.
  useEffect(() => {
    if (state.phase !== "finishing" || dictation.phase !== "idle") return;
    const timer = window.setTimeout(() => {
      latest.current.onAttach?.(state.file);
      close();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [state, dictation.phase]);

  useEffect(() => {
    if (owner !== from.current && "src" in latest.current.state) close();
  }, [owner]);

  return { state, open, cancel, done };
}
