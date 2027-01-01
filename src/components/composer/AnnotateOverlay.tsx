import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { useDictation } from "../../hooks/useDictation";
import { dataUrlToBlob, drawMark, extendMark, isMark, MARK_COLORS, markWidth, type Mark, type Point, type Tool } from "../../lib/annotation";
import { cn } from "../../lib/cn";
import { clockLabel } from "../../lib/speech";
import { Symbol } from "../Symbol";
import { Button, IconButton } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Segmented } from "../ui/nav";
import { isMacOS } from "../WindowButtons";
import { DictationPreview, useElapsed, VoiceWave } from "./DictationBar";

const TOOLS: { id: Tool; label: string }[] = [
  { id: "pen", label: "Pen" },
  { id: "arrow", label: "Arrow" },
  { id: "box", label: "Box" },
];

/** Draw on a screenshot while talking about it. */
export function AnnotateOverlay({
  src,
  dictation,
  finishing,
  onDone,
  onCancel,
}: {
  src: string;
  dictation: ReturnType<typeof useDictation>;
  finishing: boolean;
  onDone: (file: File) => void;
  onCancel: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const image = useRef<HTMLImageElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(MARK_COLORS[0]!);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [live, setLive] = useState<Mark | null>(null);
  const elapsed = useElapsed(dictation.recording?.startedAt);

  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      image.current = img;
      setSize({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.src = src;
    return () => {
      img.onload = null;
    };
  }, [src]);

  const paint = (all: Mark[]) => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx || !image.current) return;
    ctx.drawImage(image.current, 0, 0);
    all.forEach((mark) => drawMark(ctx, mark));
  };
  useEffect(() => paint(live ? [...marks, live] : marks), [marks, live, size]);

  const at = (event: PointerEvent<HTMLCanvasElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: ((event.clientX - box.left) / box.width) * size.width, y: ((event.clientY - box.top) / box.height) * size.height };
  };

  const finish = () => {
    if (finishing || !canvas.current || !size.width) return;
    paint(marks);
    onDone(new File([dataUrlToBlob(canvas.current.toDataURL("image/png"))], "annotated.png", { type: "image/png" }));
  };
  const undo = () => setMarks((all) => all.slice(0, -1));
  const keys = useRef({ finish, undo });
  keys.current = { finish, undo };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = isMacOS() ? event.metaKey : event.ctrlKey;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        keys.current.finish();
      } else if (mod && event.key.toLowerCase() === "z") {
        event.preventDefault();
        event.stopPropagation();
        keys.current.undo();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const busy = finishing || dictation.phase === "transcribing" || dictation.phase === "rewriting";
  return (
    <Dialog label="Annotate screenshot" width="wide" flush zClass="z-[120]" onClose={onCancel} onBackdrop={() => undefined}>
      <div className="flex items-center gap-3 px-3 py-2.5">
        <Segmented look="flat" label="Tool" value={tool} onChange={setTool} options={TOOLS} />
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Color">
          {MARK_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === color}
              aria-label={c}
              onClick={() => setColor(c)}
              className={cn("size-5 cursor-pointer rounded-full ring-1 ring-ink/20", c === color && "ring-2 ring-ink ring-offset-2 ring-offset-canvas")}
              style={{ background: c }}
            />
          ))}
        </div>
        <div className="flex-1" />
        <Button size="sm" variant="toolbar" disabled={!marks.length || finishing} onClick={undo}>
          Undo
        </Button>
        <Button size="sm" variant="toolbar" disabled={!marks.length || finishing} onClick={() => setMarks([])}>
          Clear
        </Button>
        <IconButton tone="flat" label="Cancel (Esc)" onClick={onCancel}>
          <Symbol name="xmark" className="size-3" />
        </IconButton>
      </div>
      <div className="flex min-h-40 items-center justify-center bg-black/20 p-3">
        <canvas
          ref={canvas}
          width={size.width}
          height={size.height}
          aria-label="Screenshot. Drag to draw."
          className="max-h-[calc(100vh-260px)] max-w-full cursor-crosshair touch-none rounded-[6px]"
          onPointerDown={(event) => {
            if (event.button !== 0 || finishing) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            setLive({ tool, color, width: markWidth(size.width, size.height), points: [at(event)] });
          }}
          onPointerMove={(event) => {
            if (!live) return;
            const point = at(event);
            setLive((mark) => (mark ? extendMark(mark, point) : mark));
          }}
          onPointerUp={() => {
            if (live && isMark(live)) setMarks((all) => [...all, live]);
            setLive(null);
          }}
          onPointerCancel={() => setLive(null)}
        />
      </div>
      <div className="min-h-10 px-4 pt-3">
        {dictation.preview ? (
          <DictationPreview preview={dictation.preview} />
        ) : (
          <p className="m-0 text-[13px] leading-relaxed text-muted">
            {dictation.recording ? "Draw on the screenshot and say what you see." : busy ? "" : "Draw on the screenshot."}
          </p>
        )}
      </div>
      <div className="flex items-center gap-2.5 px-4 py-3">
        {dictation.recording ? (
          <>
            <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-err motion-reduce:animate-none" />
            <span className="text-[12px] text-ink/80 tabular-nums">{clockLabel(elapsed)}</span>
            <VoiceWave recording={dictation.recording} className="flex-1 text-accent" />
          </>
        ) : (
          <span role="status" className="flex-1 text-[12px] text-muted">
            {dictation.phase === "starting" ? "Opening the microphone…" : dictation.phase === "rewriting" ? "Rewriting…" : busy ? "Transcribing…" : ""}
          </span>
        )}
        <Button variant="primary" disabled={busy || !size.width} onClick={finish}>
          Attach
        </Button>
      </div>
    </Dialog>
  );
}
