import type { ChatImage, ChatMessage } from "./chat-types.ts";

export type ShotSize = "small" | "medium" | "large";

/** What `browser_screenshot` reported about one picture. */
export type ShotInfo = {
  url: string;
  /** Short label for the caption, such as "Blank page". Empty when all went well. */
  warning: string;
  /** Everything the capture reported, one line each. */
  notes: string[];
};

/** Reads the result text written by `shot_text` in `browser_shot.rs`. */
export function parseShotResult(content: string, asked = ""): ShotInfo {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const head = /^Captured (https?:\/\/.+?) \(\d+×\d+\)\.?$/.exec(lines[0]?.trim() ?? "");
  let url = head?.[1] ?? (/^https?:\/\//i.test(asked.trim()) ? asked.trim() : "");
  if (!head) return { url, warning: "", notes: [] };
  const notes: string[] = [];
  let warning = "";
  let errors = 0;
  let listing = false;
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    if (listing && line.startsWith("- ")) {
      errors += 1;
      notes.push(line.slice(2));
      continue;
    }
    if (line === "Page errors:") {
      listing = true;
      continue;
    }
    const moved = /^Redirected to (https?:\/\/\S+)$/.exec(line);
    if (moved) {
      url = moved[1]!.replace(/…$/, "");
      notes.push(line);
      continue;
    }
    const status = /^The server answered HTTP (\d+)\./.exec(line);
    if (status) warning = `HTTP ${status[1]}`;
    else if (line.startsWith("The screenshot is blank")) warning ||= "Blank page";
    else if (line.startsWith("The page was still loading")) warning ||= "Still loading";
    notes.push(line);
  }
  if (!warning && errors) warning = errors === 1 ? "1 page error" : `${errors} page errors`;
  return { url, warning, notes };
}

/** Info for each of `images`, found among the tool results in `messages`. */
export function shotInfoFor(images: readonly ChatImage[], messages: readonly ChatMessage[]): ShotInfo[] {
  const found = new Map<string, ShotInfo>();
  if (images.length) {
    for (const message of messages) {
      if (message.role !== "tool" || !message.images?.length) continue;
      const info = parseShotResult(String(message.content ?? ""));
      for (const image of message.images) found.set(image.id, info);
    }
  }
  return images.map((image) => found.get(image.id) ?? { url: "", warning: "", notes: [] });
}

/** Address split for a caption: the host reads first, the rest is quieter. */
export function shotAddress(url: string): { host: string; rest: string } {
  try {
    const parsed = new URL(url);
    let rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    try {
      rest = decodeURI(rest);
    } catch {
      // Keep the encoded form.
    }
    return { host: parsed.host.replace(/^www\./, ""), rest };
  } catch {
    return { host: url, rest: "" };
  }
}

type Box = { width: number; height: number };

/** Largest box one shot fills, and the row height when several share a line. */
const SHOT_BOX: Record<ShotSize, Box & { row: number }> = {
  small: { width: 240, height: 160, row: 104 },
  medium: { width: 440, height: 300, row: 168 },
  large: { width: 720, height: 480, row: 240 },
};

const ATTACHED_BOX: Box & { row: number } = { width: 280, height: 200, row: 112 };

/** Narrowest card that still has room for its caption. */
export const SHOT_MIN_WIDTH = 200;

function natural(image: Pick<ChatImage, "width" | "height">): Box {
  const width = Number(image.width);
  const height = Number(image.height);
  return width > 0 && height > 0 ? { width, height } : { width: 1280, height: 800 };
}

/**
 * Size of a picture in the chat. It keeps its shape and is never enlarged.
 * Very tall or very wide pictures are cropped to a sane shape instead of shrinking away.
 */
export function fitShot(image: Pick<ChatImage, "width" | "height">, size: ShotSize | "attached", several: boolean): Box {
  const box = size === "attached" ? ATTACHED_BOX : SHOT_BOX[size];
  const real = natural(image);
  const ratio = Math.min(several ? 2.4 : 3, Math.max(several ? 0.6 : 0.5, real.width / real.height));
  const maxHeight = several ? box.row : box.height;
  const maxWidth = several ? box.row * 2.4 : box.width;
  let height = Math.min(maxHeight, maxWidth / ratio, real.height);
  let width = height * ratio;
  if (width > real.width) {
    width = real.width;
    height = width / ratio;
  }
  return { width: Math.max(32, Math.round(width)), height: Math.max(32, Math.round(height)) };
}

/** How many shots of a group show before the rest fold into a "+N" tile. */
export const SHOTS_SHOWN = 6;

export function foldedShots(count: number, expanded: boolean): number {
  return expanded || count <= SHOTS_SHOWN + 1 ? count : SHOTS_SHOWN;
}

/** Rough height of a group of shots, caption included. */
export function shotsHeight(images: readonly Pick<ChatImage, "width" | "height">[], size: ShotSize): number {
  if (!images.length) return 0;
  if (images.length === 1) return fitShot(images[0]!, size, false).height + 30;
  return SHOT_BOX[size].row;
}

/** Same pictures from the same files. A fresh copy of the history is not a change. */
export function sameImages(a: readonly ChatImage[], b: readonly ChatImage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((left, i) => {
    const right = b[i]!;
    return (
      left === right ||
      (left.id === right.id &&
        left.path === right.path &&
        left.previewUrl === right.previewUrl &&
        left.name === right.name &&
        left.width === right.width &&
        left.height === right.height &&
        left.sourcePath === right.sourcePath &&
        left.kind === right.kind)
    );
  });
}

export function sameShotInfo(a?: readonly ShotInfo[], b?: readonly ShotInfo[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((left, i) => {
    const right = b[i]!;
    return (
      left === right ||
      (left.url === right.url &&
        left.warning === right.warning &&
        left.notes.length === right.notes.length &&
        left.notes.every((note, n) => note === right.notes[n]))
    );
  });
}
