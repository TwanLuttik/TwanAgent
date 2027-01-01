/** Marks drawn over a screenshot. Points are in image pixels. */

export type Tool = "pen" | "arrow" | "box";
export type Point = { x: number; y: number };
export type Mark = { tool: Tool; color: string; width: number; points: Point[] };

export const MARK_COLORS = ["#ff3b30", "#ffcc00", "#0a84ff", "#34c759", "#ffffff"];

/** Line width that reads the same on any screenshot. */
export function markWidth(width: number, height: number): number {
  return Math.max(3, Math.round(Math.max(width, height) / 320));
}

/** The two ends of an arrowhead. */
export function arrowHead(from: Point, to: Point, size: number): [Point, Point] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const at = (turn: number) => ({ x: to.x - size * Math.cos(angle + turn), y: to.y - size * Math.sin(angle + turn) });
  return [at(0.5), at(-0.5)];
}

/** A click without a drag leaves no shape. */
export function isMark(mark: Mark): boolean {
  const a = mark.points[0];
  const b = mark.points[mark.points.length - 1];
  if (!a || !b) return false;
  return mark.tool === "pen" || Math.hypot(b.x - a.x, b.y - a.y) > mark.width * 2;
}

export function extendMark(mark: Mark, point: Point): Mark {
  return { ...mark, points: mark.tool === "pen" ? [...mark.points, point] : [mark.points[0]!, point] };
}

export function drawMark(ctx: CanvasRenderingContext2D, mark: Mark) {
  const a = mark.points[0];
  const b = mark.points[mark.points.length - 1];
  if (!a || !b) return;
  ctx.strokeStyle = mark.color;
  ctx.lineWidth = mark.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (mark.tool === "box") {
    ctx.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  } else if (mark.tool === "arrow") {
    const [l, r] = arrowHead(a, b, mark.width * 5);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.moveTo(l.x, l.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(r.x, r.y);
  } else {
    ctx.moveTo(a.x, a.y);
    for (const p of mark.points) ctx.lineTo(p.x, p.y);
  }
  ctx.stroke();
}

export function dataUrlToBlob(url: string): Blob {
  const [head = "", body = ""] = url.split(",");
  const type = /^data:([^;]+)/.exec(head)?.[1] ?? "image/png";
  const raw = atob(body);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type });
}
