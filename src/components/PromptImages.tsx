import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatImage } from "../lib/core";
import { isFileAttachment, prettyFilePath } from "../lib/image";
import { loadScreenshotSize, subscribePrefs, type ScreenshotSize } from "../lib/prefs";
import { FileIcon } from "./FileIcon";
import { Symbol } from "./Symbol";
import { IconButton } from "./ui/button";

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const LIGHTBOX_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const LIGHTBOX_ENTER_MS = 180;
const LIGHTBOX_EXIT_MS = 150;

export function PromptImages({
  images,
  onRemove,
  frame = "chip",
}: {
  images: ChatImage[];
  onRemove?: (id: string) => void;
  /** `page` is a browser shot. It follows the Appearance size. Chips stay small. */
  frame?: "chip" | "page";
}) {
  const pageSize = useScreenshotSize();
  const shot = frame === "page" ? pageSize : "chip";
  const [open, setOpen] = useState<ChatImage | null>(null);
  if (!images.length) return null;
  return (
    <div className={`flex flex-wrap ${onRemove ? "gap-2.5 pt-1 pr-1" : shot === "chip" ? "gap-1.5" : "gap-2"}`}>
      {images.map((img) => (
        <div key={img.id} className="relative">
          {isFileAttachment(img) ? (
            <div
              title={img.name || "File"}
              className="flex h-14 max-w-56 items-center gap-2 overflow-hidden rounded-md border border-line/50 bg-wash px-2.5"
            >
              <FileIcon name={img.name || "file"} className="size-7" />
              <span className="min-w-0 truncate text-[12px] text-ink">{img.name || "File"}</span>
            </div>
          ) : (
            <ImageThumb image={img} frame={shot} onOpen={() => setOpen(img)} />
          )}
          {onRemove ? (
            <button
              type="button"
              aria-label={`Remove ${img.name || (isFileAttachment(img) ? "file" : "image")}`}
              title="Remove"
              onClick={() => onRemove(img.id)}
              className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-line/70 bg-canvas text-ink shadow-[0_1px_3px_rgba(0,0,0,0.16)] hover:bg-wash"
            >
              <Symbol name="xmark" className="size-2.5" />
            </button>
          ) : null}
        </div>
      ))}
      {open ? <ImageLightbox image={open} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}

function useScreenshotSize(): ScreenshotSize {
  const [size, setSize] = useState(loadScreenshotSize);
  useEffect(() => subscribePrefs(() => setSize(loadScreenshotSize())), []);
  return size;
}

/** Landscape frame for a page shot. The top of the page stays in view. */
export function screenshotFrameClass(size: ScreenshotSize): string {
  if (size === "small") return "h-24 w-40 max-w-full object-cover object-top";
  if (size === "large") return "h-72 w-[30rem] max-w-full object-cover object-top";
  return "h-44 w-72 max-w-full object-cover object-top";
}

function ImageThumb({
  image,
  frame,
  onOpen,
}: {
  image: ChatImage;
  frame: "chip" | ScreenshotSize;
  onOpen: () => void;
}) {
  const src = image.previewUrl || (image.path ? convertFileSrc(image.path) : "");
  const linked = image.sourcePath?.trim() ?? "";
  const frameClass = frame === "chip" ? "h-14 w-14 object-cover" : screenshotFrameClass(frame);
  if (!src) {
    return (
      <div
        aria-label={image.name || "Image"}
        className={`${frame === "chip" ? "h-14 w-14" : frameClass} rounded-md border border-line/50 bg-wash`}
      />
    );
  }
  return (
    <span className="group relative block max-w-full">
      <button
        type="button"
        aria-label={`Enlarge ${image.name || "image"}`}
        title={linked || image.name || "Enlarge"}
        onClick={onOpen}
        className="block max-w-full overflow-hidden rounded-md border border-line/50 transition duration-150 group-hover:border-accent/50 group-hover:shadow-card"
      >
        <img
          src={src}
          alt={image.name || "Image"}
          className={`${frameClass} transition duration-150 group-hover:scale-105`}
        />
      </button>
      {linked ? <FilePathTip path={linked} /> : null}
    </span>
  );
}

export function FilePathTip({ path }: { path: string }) {
  const pretty = prettyFilePath(path);
  if (!pretty) return null;
  return (
    <span
      role="tooltip"
      title={path}
      className="pointer-events-none absolute bottom-full left-0 z-30 mb-1 hidden max-w-64 truncate rounded-md border border-line/70 bg-panel px-1.5 py-0.5 text-left text-[11px] font-normal text-muted shadow-card group-hover:block"
    >
      {pretty}
    </span>
  );
}

function ImageLightbox({ image, onClose }: { image: ChatImage; onClose: () => void }) {
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const panel = panelRef.current;
    if (!overlay || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    overlay.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: LIGHTBOX_ENTER_MS,
      easing: LIGHTBOX_EASE,
      fill: "both",
    });
    panel?.animate(
      [
        { opacity: 0, transform: "translateY(8px) scale(0.98)" },
        { opacity: 1, transform: "translateY(0) scale(1)" },
      ],
      { duration: LIGHTBOX_ENTER_MS, easing: LIGHTBOX_EASE, fill: "both" },
    );
  }, []);

  function requestClose() {
    if (closing.current) return;
    closing.current = true;
    const overlay = overlayRef.current;
    const panel = panelRef.current;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || !overlay) {
      onClose();
      return;
    }
    overlay.style.pointerEvents = "none";
    const fade = overlay.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: LIGHTBOX_EXIT_MS,
      easing: LIGHTBOX_EASE,
      fill: "forwards",
    });
    panel?.animate(
      [
        { opacity: 1, transform: "translateY(0) scale(1)" },
        { opacity: 0, transform: "translateY(6px) scale(0.98)" },
      ],
      { duration: LIGHTBOX_EXIT_MS, easing: LIGHTBOX_EASE, fill: "forwards" },
    );
    const finish = () => onClose();
    fade.onfinish = finish;
    window.setTimeout(finish, LIGHTBOX_EXIT_MS + 40);
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        requestClose();
      }
      else if (event.key === "+" || event.key === "=") setZoom((value) => clampZoom(value * 1.25));
      else if (event.key === "-" || event.key === "_") setZoom((value) => clampZoom(value / 1.25));
      else if (event.key === "0") {
        setZoom(MIN_ZOOM);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  function zoomBy(factor: number) {
    setZoom((value) => {
      const next = clampZoom(value * factor);
      if (next === MIN_ZOOM) setPan({ x: 0, y: 0 });
      return next;
    });
  }

  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={image.name || "Image"}
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-hidden rounded-[10px] bg-black/80 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div className="absolute top-4 right-4 z-10 flex items-center gap-1">
        <LightboxButton label="Zoom out" name="minus" disabled={zoom <= MIN_ZOOM} onClick={() => zoomBy(1 / 1.25)} />
        <button
          type="button"
          onClick={() => {
            setZoom(MIN_ZOOM);
            setPan({ x: 0, y: 0 });
          }}
          className="h-7 min-w-12 rounded-[6px] bg-white/10 px-2 text-[12px] tabular-nums text-white hover:bg-white/16"
          title="Actual size"
        >
          {Math.round(zoom * 100)}%
        </button>
        <LightboxButton label="Zoom in" name="plus" disabled={zoom >= MAX_ZOOM} onClick={() => zoomBy(1.25)} />
        <LightboxButton label="Close" name="xmark" onClick={requestClose} />
      </div>
      {image.name ? (
        <div className="pointer-events-none absolute top-4 left-4 z-10 max-w-[50vw] truncate text-[13px] text-white/80">
          {image.name}
        </div>
      ) : null}
      <div ref={panelRef} className="flex max-h-full max-w-full items-center justify-center">
        <img
        src={image.previewUrl || convertFileSrc(image.path)}
        alt={image.name || "Image"}
        draggable={false}
        onWheel={(event) => {
          event.preventDefault();
          zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
        }}
        onDoubleClick={() => {
          if (zoom > MIN_ZOOM) {
            setZoom(MIN_ZOOM);
            setPan({ x: 0, y: 0 });
          } else {
            setZoom(2);
          }
        }}
        onPointerDown={(event) => {
          if (zoom <= MIN_ZOOM) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          setPan({ x: start.panX + event.clientX - start.x, y: start.panY + event.clientY - start.y });
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
        className={`max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] select-none object-contain shadow-card ${
          zoom > MIN_ZOOM ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
        }`}
        />
      </div>
    </div>,
    document.body,
  );
}

function LightboxButton({
  label,
  name,
  onClick,
  disabled,
}: {
  label: string;
  name: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <IconButton
      label={label}
      disabled={disabled}
      onClick={onClick}
      className="bg-white/10 text-white hover:bg-white/16 hover:text-white"
    >
      <Symbol name={name} className="size-3.5" />
    </IconButton>
  );
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}
