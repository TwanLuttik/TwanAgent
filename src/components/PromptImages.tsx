import { convertFileSrc } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { ChatImage } from "../lib/core";
import { isFileAttachment, prettyFilePath } from "../lib/image";
import { fitShot, foldedShots, sameImages, sameShotInfo, SHOT_MIN_WIDTH, shotAddress, type ShotInfo } from "../lib/page-shot";
import { loadScreenshotSize, subscribePrefs, type ScreenshotSize } from "../lib/prefs";
import { flipsLink, useOpenLink } from "./ChatMarkdown";
import { FileIcon } from "./FileIcon";
import { Symbol } from "./Symbol";
import { IconButton } from "./ui/button";
import { controlTransition, focusRing } from "./ui/styles";

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const LIGHTBOX_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const LIGHTBOX_ENTER_MS = 180;
const LIGHTBOX_EXIT_MS = 150;
const CAPTION_PX = 28;

type PromptImagesProps = {
  images: ChatImage[];
  onRemove?: (id: string) => void;
  /**
   * `page` is a browser shot and follows the Appearance size. `attached` is a
   * picture sent in a message. Chips stay small and square.
   */
  frame?: "chip" | "attached" | "page";
  /** Address and problems of each shot, aligned with `images`. */
  info?: ShotInfo[];
};

/** A running chat hands over fresh copies of the same pictures. Those are skipped. */
export const PromptImages = memo(PromptImagesView, (a, b) =>
  a.frame === b.frame && a.onRemove === b.onRemove && sameImages(a.images, b.images) && sameShotInfo(a.info, b.info),
);

function PromptImagesView({ images, onRemove, frame = "chip", info }: PromptImagesProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const close = useCallback(() => setOpenId(null), []);
  const expand = useCallback(() => setExpanded(true), []);
  if (!images.length) return null;
  const openAt = openId === null ? -1 : images.findIndex((img) => img.id === openId);
  const lightbox = openAt >= 0 ? <ImageLightbox images={images} info={info} start={openAt} onClose={close} /> : null;

  if (frame === "page") {
    return (
      <>
        <ShotGroup images={images} info={info} expanded={expanded} onExpand={expand} onOpen={setOpenId} />
        {lightbox}
      </>
    );
  }

  const attached = frame === "attached";
  const several = images.filter((img) => !isFileAttachment(img)).length > 1;
  return (
    <div className={`flex flex-wrap ${onRemove ? "gap-2.5 pt-1 pr-1" : attached ? "items-end gap-1.5" : "gap-1.5"}`}>
      {images.map((img) => (
        <div key={img.id} className="relative max-w-full min-w-0">
          {isFileAttachment(img) ? (
            <div
              title={img.name || "File"}
              className="flex h-14 max-w-56 items-center gap-2 overflow-hidden rounded-md border border-line/50 bg-wash px-2.5"
            >
              <FileIcon name={img.name || "file"} className="size-7" />
              <span className="min-w-0 truncate text-[12px] text-ink">{img.name || "File"}</span>
            </div>
          ) : (
            <ImageThumb image={img} attached={attached} several={several} onOpen={setOpenId} />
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
      {lightbox}
    </div>
  );
}

export function useScreenshotSize(): ScreenshotSize {
  return useSyncExternalStore(subscribePrefs, loadScreenshotSize, loadScreenshotSize);
}

function imageSrc(image: ChatImage): string {
  return image.previewUrl || (image.path ? convertFileSrc(image.path) : "");
}

/** Pictures already drawn once. Mounting one again shows it at once, without a fade. */
const drawn = new Set<string>();

function remember(src: string) {
  if (drawn.size > 500) drawn.clear();
  drawn.add(src);
}

function Picture({ src, alt, className = "" }: { src: string; alt: string; className?: string }) {
  const [state, setState] = useState<{ src: string; is: "wait" | "shown" | "failed" }>(() => ({
    src,
    is: drawn.has(src) ? "shown" : "wait",
  }));
  const [known] = useState(() => drawn.has(src));
  const is = !src ? "failed" : state.src === src ? state.is : drawn.has(src) ? "shown" : "wait";
  if (is === "failed") {
    return (
      <span role="img" aria-label={`${alt} is unavailable`} title="This image is no longer available" className="flex size-full items-center justify-center bg-wash text-muted/60">
        <Symbol name="photo" className="size-4" />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      draggable={false}
      decoding={known ? "sync" : "async"}
      onLoad={() => {
        remember(src);
        if (is !== "shown") setState({ src, is: "shown" });
      }}
      onError={() => {
        drawn.delete(src);
        setState({ src, is: "failed" });
      }}
      className={`block size-full object-cover object-top select-none ${
        known ? "" : `transition-opacity duration-200 motion-reduce:transition-none ${is === "shown" ? "opacity-100" : "opacity-0"}`
      } ${className}`}
    />
  );
}

const ImageThumb = memo(
  function ImageThumb({
    image,
    attached,
    several,
    onOpen,
  }: {
    image: ChatImage;
    attached: boolean;
    several: boolean;
    onOpen: (id: string) => void;
  }) {
    const src = imageSrc(image);
    const linked = image.sourcePath?.trim() ?? "";
    const box = attached ? fitShot(image, "attached", several) : { width: 56, height: 56 };
    return (
      <span className="group relative block max-w-full">
        <button
          type="button"
          aria-label={`Enlarge ${image.name || "image"}`}
          title={linked || image.name || "Enlarge"}
          disabled={!src}
          onClick={() => onOpen(image.id)}
          style={{ width: box.width, aspectRatio: `${box.width} / ${box.height}` }}
          className={`relative block max-w-full cursor-zoom-in overflow-hidden bg-wash ${attached ? "rounded-[8px]" : "rounded-md"} ${focusRing}`}
        >
          <Picture src={src} alt={image.name || "Image"} className={attached ? "" : "object-center!"} />
          <Edge />
        </button>
        {linked ? <FilePathTip path={linked} /> : null}
      </span>
    );
  },
  (a, b) => a.attached === b.attached && a.several === b.several && a.onOpen === b.onOpen && sameImages([a.image], [b.image]),
);

/** A hairline over the picture, so a dark page still has an edge on a dark chat. */
function Edge() {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-ink/12 ring-inset group-hover:ring-ink/30 ${controlTransition}`}
    />
  );
}

function ShotGroup({
  images,
  info,
  expanded,
  onExpand,
  onOpen,
}: {
  images: ChatImage[];
  info?: ShotInfo[];
  expanded: boolean;
  onExpand: () => void;
  onOpen: (id: string) => void;
}) {
  const size = useScreenshotSize();
  if (images.length === 1) return <ShotCard image={images[0]!} info={info?.[0]} size={size} onOpen={onOpen} />;
  const shown = foldedShots(images.length, expanded);
  return (
    <div className="flex flex-wrap items-start gap-2">
      {images.slice(0, shown).map((img, i) => (
        <ShotTile
          key={img.id}
          image={img}
          info={info?.[i]}
          size={size}
          more={i === shown - 1 ? images.length - shown : 0}
          onOpen={onOpen}
          onExpand={onExpand}
        />
      ))}
    </div>
  );
}

function shotName(image: ChatImage, info?: ShotInfo): string {
  if (!info?.url) return image.name || "Screenshot";
  const { host, rest } = shotAddress(info.url);
  return `${host}${rest}`;
}

function Address({ image, info }: { image: ChatImage; info?: ShotInfo }) {
  if (!info?.url) return <span className="min-w-0 truncate">{image.name || "Screenshot"}</span>;
  const { host, rest } = shotAddress(info.url);
  return (
    <span className="min-w-0 truncate">
      <span className="text-ink/85">{host}</span>
      {rest}
    </span>
  );
}

function Warning({ info }: { info?: ShotInfo }) {
  if (!info?.warning) return null;
  return (
    <span title={info.notes.join("\n")} className="flex shrink-0 items-center gap-1 text-warn">
      <Symbol name="exclamationmark.triangle" className="size-3" />
      {info.warning}
    </span>
  );
}

function OpenPage({ url, className = "" }: { url?: string; className?: string }) {
  const openLink = useOpenLink();
  if (!url) return null;
  return (
    <IconButton
      label="Open page"
      size="sm"
      tone="flat"
      className={className}
      onClick={(event) => openLink(url, flipsLink(event))}
    >
      <Symbol name="arrow.up.forward" className="size-3" />
    </IconButton>
  );
}

/** One shot, whole, with the address it came from underneath. */
function ShotCard({ image, info, size, onOpen }: { image: ChatImage; info?: ShotInfo; size: ScreenshotSize; onOpen: (id: string) => void }) {
  const box = fitShot(image, size, false);
  const width = Math.max(box.width, SHOT_MIN_WIDTH);
  const name = shotName(image, info);
  return (
    <figure style={{ width: width + 2 }} className="group m-0 max-w-full overflow-hidden rounded-[10px] border border-ink/12 bg-panel transition-colors duration-150 hover:border-ink/25">
      <button
        type="button"
        aria-label={`Enlarge ${name}`}
        onClick={() => onOpen(image.id)}
        className={`relative flex w-full cursor-zoom-in justify-center bg-wash ${focusRing} focus-visible:ring-inset`}
      >
        <span className="block max-w-full" style={{ width: box.width, aspectRatio: `${box.width} / ${box.height}` }}>
          <Picture src={imageSrc(image)} alt={`Screenshot of ${name}`} />
        </span>
        <span aria-hidden className="pointer-events-none absolute top-2 right-2 flex size-6 items-center justify-center rounded-[6px] bg-black/60 text-white opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:opacity-100">
          <Symbol name="arrow.up.left.and.arrow.down.right" className="size-3" />
        </span>
      </button>
      <figcaption style={{ height: CAPTION_PX }} className="flex items-center gap-1.5 border-t border-ink/10 pr-1 pl-2.5 text-[11px] text-muted">
        <Symbol name="globe" className="size-3 shrink-0" />
        <span className="flex min-w-0 flex-1" title={info?.url || image.name}>
          <Address image={image} info={info} />
        </span>
        {info?.warning ? (
          <Warning info={info} />
        ) : width >= 300 && image.width && image.height ? (
          <span className="shrink-0 pr-1 tabular-nums text-muted/70">
            {image.width}×{image.height}
          </span>
        ) : null}
        <OpenPage url={info?.url} />
      </figcaption>
    </figure>
  );
}

/** One of several shots. The address shows on hover. */
const ShotTile = memo(
  function ShotTile({
    image,
    info,
    size,
    more,
    onOpen,
    onExpand,
  }: {
    image: ChatImage;
    info?: ShotInfo;
    size: ScreenshotSize;
    more: number;
    onOpen: (id: string) => void;
    onExpand: () => void;
  }) {
    const box = fitShot(image, size, true);
    const name = shotName(image, info);
    return (
      <button
        type="button"
        aria-label={more ? `Show ${more} more screenshots` : `Enlarge ${name}`}
        title={more ? undefined : [info?.url || image.name, ...(info?.notes ?? [])].filter(Boolean).join("\n")}
        onClick={() => (more ? onExpand() : onOpen(image.id))}
        style={{ width: box.width, aspectRatio: `${box.width} / ${box.height}` }}
        className={`group relative block max-w-full overflow-hidden rounded-[8px] bg-wash text-left ${more ? "cursor-pointer" : "cursor-zoom-in"} ${focusRing}`}
      >
        <Picture src={imageSrc(image)} alt={`Screenshot of ${name}`} />
        {more ? (
          <span className="absolute inset-0 flex items-center justify-center bg-black/60 text-[15px] font-medium text-white tabular-nums hover:bg-black/50">
            +{more}
          </span>
        ) : (
          <>
            {info?.warning ? (
              <span className="absolute top-1.5 left-1.5 flex h-5 max-w-[calc(100%-12px)] items-center gap-1 rounded-[5px] bg-black/70 px-1.5 text-[11px] whitespace-nowrap text-[#ffb340] backdrop-blur-sm">
                <Symbol name="exclamationmark.triangle" className="size-3 shrink-0" />
                <span className="truncate">{info.warning}</span>
              </span>
            ) : null}
            {info?.url ? (
              <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/75 to-transparent px-2 pt-5 pb-1.5 text-[11px] text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
                {name}
              </span>
            ) : null}
          </>
        )}
        <Edge />
      </button>
    );
  },
  (a, b) =>
    a.size === b.size &&
    a.more === b.more &&
    a.onOpen === b.onOpen &&
    sameImages([a.image], [b.image]) &&
    (a.info === b.info || Boolean(a.info && b.info && sameShotInfo([a.info], [b.info]))),
);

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

const NO_PAN = { x: 0, y: 0 };

function keepInView(el: HTMLElement | null) {
  el?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function ImageLightbox({
  images,
  info,
  start,
  onClose,
}: {
  images: ChatImage[];
  info?: ShotInfo[];
  start: number;
  onClose: () => void;
}) {
  const [currentId, setCurrentId] = useState(images[start]?.id ?? "");
  const [zoom, setZoom] = useState(MIN_ZOOM);
  const [pan, setPan] = useState(NO_PAN);
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const openLink = useOpenLink();

  const found = images.findIndex((img) => img.id === currentId);
  const at = found >= 0 ? found : start;
  const image = images[at]!;
  const about = info?.[at];
  const viewable = images.filter((img) => !isFileAttachment(img));
  const place = viewable.findIndex((img) => img.id === image.id);
  const notes = about?.notes ?? [];
  const strip = viewable.length > 1;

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

  const requestClose = useCallback(() => {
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
    fade.onfinish = onClose;
    window.setTimeout(onClose, LIGHTBOX_EXIT_MS + 40);
  }, [onClose]);

  const reset = () => {
    setZoom(MIN_ZOOM);
    setPan(NO_PAN);
  };
  const zoomBy = (factor: number) => {
    const next = clampZoom(zoom * factor);
    setZoom(next);
    if (next === MIN_ZOOM) setPan(NO_PAN);
  };
  const show = (id: string) => {
    setCurrentId(id);
    reset();
  };
  const step = (by: number) => {
    if (viewable.length < 2) return;
    const next = viewable[(place + by + viewable.length) % viewable.length];
    if (next) show(next.id);
  };

  const onKey = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    onKey.current = (event) => {
      const act: Record<string, () => void> = {
        Escape: requestClose,
        "+": () => zoomBy(1.25),
        "=": () => zoomBy(1.25),
        "-": () => zoomBy(1 / 1.25),
        _: () => zoomBy(1 / 1.25),
        "0": reset,
        ...(strip ? { ArrowLeft: () => step(-1), ArrowRight: () => step(1) } : {}),
      };
      const run = Object.prototype.hasOwnProperty.call(act, event.key) ? act[event.key] : undefined;
      if (!run || ((event.metaKey || event.ctrlKey) && event.key.startsWith("Arrow"))) return;
      event.preventDefault();
      event.stopPropagation();
      run();
    };
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKey.current(event);
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  const title = about?.url ? shotName(image, about) : image.name;
  const below = (strip ? 76 : 0) + (notes.length ? Math.min(notes.length, 4) * 18 + 20 : 0);
  return createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={title || "Image"}
      className="fixed inset-0 z-[100] flex items-center justify-center overflow-hidden rounded-[10px] bg-black/90 backdrop-blur-sm"
      style={{ paddingTop: 56, paddingBottom: 16 + below }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget || event.target === panelRef.current) requestClose();
      }}
    >
      <div className="absolute inset-x-4 top-4 z-10 flex items-center gap-3 pointer-events-none [&>*]:pointer-events-auto">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-[13px] text-white/85">
          {strip ? (
            <span className="shrink-0 text-white/50 tabular-nums">
              {place + 1} / {viewable.length}
            </span>
          ) : null}
          {title ? (
            <span className="min-w-0 truncate" title={about?.url || title}>
              {title}
            </span>
          ) : null}
          {image.width && image.height ? (
            <span className="shrink-0 text-[12px] text-white/45 tabular-nums">
              {image.width}×{image.height}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1 rounded-[9px] bg-black/50 p-1 backdrop-blur-md">
          {about?.url ? (
            <LightboxButton
              label="Open page"
              name="arrow.up.forward"
              onClick={(event) => {
                openLink(about.url, flipsLink(event));
                requestClose();
              }}
            />
          ) : null}
          <LightboxButton label="Zoom out" name="minus" disabled={zoom <= MIN_ZOOM} onClick={() => zoomBy(1 / 1.25)} />
          <button
            type="button"
            onClick={reset}
            className="h-7 min-w-12 cursor-pointer rounded-[6px] bg-white/10 px-2 text-[12px] tabular-nums text-white hover:bg-white/16"
            title="Fit to window"
          >
            {Math.round(zoom * 100)}%
          </button>
          <LightboxButton label="Zoom in" name="plus" disabled={zoom >= MAX_ZOOM} onClick={() => zoomBy(1.25)} />
          <LightboxButton label="Close" name="xmark" onClick={requestClose} />
        </div>
      </div>
      <div ref={panelRef} className="flex max-h-full max-w-full items-center justify-center">
        <img
          key={image.id}
          src={imageSrc(image)}
          alt={title || "Image"}
          draggable={false}
          onWheel={(event) => {
            // A trackpad sends many small steps, a mouse wheel a few large ones.
            const delta = Math.max(-60, Math.min(60, event.deltaY));
            zoomBy(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.004)));
          }}
          onDoubleClick={() => (zoom > MIN_ZOOM ? reset() : setZoom(2))}
          onPointerDown={(event) => {
            if (zoom <= MIN_ZOOM) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
          }}
          onPointerMove={(event) => {
            const held = drag.current;
            if (!held) return;
            setPan({ x: held.panX + event.clientX - held.x, y: held.panY + event.clientY - held.y });
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            maxHeight: `calc(100vh - ${72 + below}px)`,
            maxWidth: `calc(100vw - ${strip ? 128 : 32}px)`,
          }}
          className={`rounded-[6px] object-contain shadow-[0_12px_48px_rgb(0_0_0/0.5)] select-none ${
            zoom > MIN_ZOOM ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
          }`}
        />
      </div>
      {strip ? (
        <>
          <StepButton side="left" onClick={() => step(-1)} />
          <StepButton side="right" onClick={() => step(1)} />
        </>
      ) : null}
      {below ? (
        <div className="pointer-events-none absolute inset-x-4 bottom-4 z-10 flex flex-col items-center gap-3 [&>*]:pointer-events-auto">
          {notes.length ? (
            <ul className="m-0 max-h-[88px] max-w-[min(720px,100%)] list-none overflow-y-auto rounded-[8px] bg-black/70 px-3 py-2 text-[12px] leading-[18px] text-white/80 backdrop-blur-md">
              {notes.map((note, i) => (
                <li key={i} className="flex items-start gap-1.5 [overflow-wrap:anywhere]">
                  <Symbol name={note.startsWith("Redirected") ? "arrow.turn.down.right" : "exclamationmark.triangle"} className={`mt-[3px] size-3 shrink-0 ${note.startsWith("Redirected") ? "text-white/50" : "text-[#ffb340]"}`} />
                  {note}
                </li>
              ))}
            </ul>
          ) : null}
          {strip ? (
            <div className="flex max-w-full gap-1.5 overflow-x-auto rounded-[10px] bg-black/50 p-1.5 backdrop-blur-md">
              {viewable.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  aria-label={`Show ${img.name || "image"}`}
                  aria-current={img.id === image.id}
                  ref={img.id === image.id ? keepInView : undefined}
                  onClick={() => show(img.id)}
                  className={`h-12 w-[72px] shrink-0 cursor-pointer overflow-hidden rounded-[5px] bg-white/10 transition-opacity ${
                    img.id === image.id ? "ring-2 ring-white" : "opacity-50 hover:opacity-90"
                  }`}
                >
                  <Picture src={imageSrc(img)} alt="" />
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

function StepButton({ side, onClick }: { side: "left" | "right"; onClick: () => void }) {
  const label = side === "left" ? "Previous image" : "Next image";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`absolute top-1/2 z-10 flex size-9 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-black/50 text-white backdrop-blur-md hover:bg-white/20 ${side === "left" ? "left-4" : "right-4"}`}
    >
      <Symbol name={`chevron.${side}`} className="size-4" />
    </button>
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
  onClick: (event: MouseEvent) => void;
  disabled?: boolean;
}) {
  return (
    <IconButton
      label={label}
      tone="flat"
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
