import { arr, obj, plan, str, strings } from "../protocol/normalize.ts";
import type { Card, Plan } from "../protocol/types.ts";

export type Stat = { label: string; value: string; change: string; tone: string };
export type Point = { label: string; value: number };
export type Finding = { title: string; detail: string; severity: string; path: string };
export type FileRef = { path: string; note: string };

type Base = { title: string; note: string };
export type CardView =
  | (Base & { kind: "stats"; stats: Stat[] })
  | (Base & { kind: "chart"; chart: "bar" | "line"; unit: string; points: Point[] })
  | (Base & { kind: "findings"; action: string; findings: Finding[]; /** What followed on the host. */ after: string; picked: string[] })
  | (Base & { kind: "files"; files: FileRef[] })
  | (Base & { kind: "plan"; plan: Plan });

const rows = (v: unknown, max: number) => arr(v).slice(0, max).map(obj);

/** Null for unknown kinds and empty cards. */
export function readCard(card: Card | undefined): CardView | null {
  if (!card) return null;
  let raw = card.data;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const d = obj(raw);
  const base = { title: card.title || str(d.title), note: str(d.note) };
  switch (card.kind) {
    case "stats": {
      const stats = rows(d.stats, 8).map((r) => ({ label: str(r.label), value: str(r.value), change: str(r.change), tone: str(r.tone) })).filter((r) => r.label);
      return stats.length ? { ...base, kind: "stats", stats } : null;
    }
    case "chart": {
      const points = rows(d.points, 60).filter((r) => typeof r.value === "number" && Number.isFinite(r.value)).map((r) => ({ label: str(r.label), value: r.value as number }));
      return points.length > 1 ? { ...base, kind: "chart", chart: d.chart === "line" ? "line" : "bar", unit: str(d.unit), points } : null;
    }
    case "findings": {
      const findings = rows(d.findings, 20).map((r) => ({ title: str(r.title), detail: str(r.detail), severity: str(r.severity), path: str(r.path) })).filter((r) => r.title);
      return findings.length ? { ...base, kind: "findings", action: str(d.action) || "Fix", findings, after: str(d.after), picked: strings(d.picked) } : null;
    }
    case "files": {
      const files = rows(d.files, 20).map((r) => ({ path: str(r.path), note: str(r.note) })).filter((r) => r.path);
      return files.length ? { ...base, kind: "files", files } : null;
    }
    case "plan": {
      const p = plan(d, base.title);
      return p ? { ...base, title: p.title, kind: "plan", plan: p } : null;
    }
    default:
      return null;
  }
}

/** Same wording as the desktop, which recognizes it. */
export function findingsRequest(card: { title: string; action: string }, picked: readonly Finding[], from = ""): string {
  const source = from ? `"${card.title}" (${from})` : `"${card.title}"`;
  const lines = picked.map((row) => `- ${row.title}${row.path ? ` (${row.path})` : ""}`);
  return `${card.action} ${picked.length === 1 ? "this" : "these"} from ${source}:\n${lines.join("\n")}`;
}

export const planDone = (p: Plan) => p.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
