import { isEventTrigger, isOnceTrigger, readTrigger, triggerLabel, WEEKDAYS, type CaptainMemory, type CaptainRoutine } from "./captain-settings.ts";
import { dayLabel, dayStart, daysBetween, matches, searchWords } from "./captain-story-view.ts";
import type { FeedItem } from "./captain-timeline.ts";
import { formatRelativeAge } from "./relative-time.ts";

/** Routines as an agenda and memories as a timeline. */

export type AgendaRow = { key: string; routine: CaptainRoutine; at: number; /** A later run of a routine already listed. */ repeat: boolean };
export type AgendaDay = { key: string; label: string; rows: AgendaRow[] };
export type Agenda = { days: AgendaDay[]; watching: CaptainRoutine[]; paused: CaptainRoutine[]; finished: CaptainRoutine[]; next: string };

export const routineFinished = (row: CaptainRoutine) => isOnceTrigger(row.trigger) && !row.enabled && row.last_run > 0;

/** Interval of an `every` trigger in ms, or 0. */
export function intervalOf(trigger: string): number {
  const form = readTrigger(trigger);
  return form.kind === "every" ? form.count * (form.unit === "h" ? 3_600_000 : 60_000) : 0;
}

export function routineAgenda(routines: readonly CaptainRoutine[], query = "", now = Date.now()): Agenda {
  const words = searchWords(query);
  const out: Agenda = { days: [], watching: [], paused: [], finished: [], next: "" };
  const timed: AgendaRow[] = [];
  const untimed: AgendaRow[] = [];
  for (const routine of routines) {
    if (!matches(words, routine.title, routine.prompt, triggerLabel(routine.trigger), routine.last_status)) continue;
    if (routineFinished(routine)) out.finished.push(routine);
    else if (!routine.enabled) out.paused.push(routine);
    else if (isEventTrigger(routine.trigger)) out.watching.push(routine);
    else (routine.next_run ? timed : untimed).push({ key: routine.id, routine, at: routine.next_run, repeat: false });
  }
  timed.sort((a, b) => a.at - b.at);
  out.next = timed[0]?.routine.id ?? "";
  // One glimpse of the run after, for intervals long enough to be worth a row.
  const repeats: AgendaRow[] = [];
  for (const row of timed) {
    const every = intervalOf(row.routine.trigger);
    const at = row.at + every;
    if (every >= 3_600_000 && daysBetween(row.at, at) === 0 && !words.length) repeats.push({ key: `${row.key}+`, routine: row.routine, at, repeat: true });
  }
  for (const row of [...timed, ...repeats].sort((a, b) => a.at - b.at)) {
    // An overdue run is due now.
    const day = dayStart(Math.max(row.at, now));
    const key = String(day);
    const last = out.days[out.days.length - 1];
    if (last?.key === key) last.rows.push(row);
    else out.days.push({ key, label: dayLabel(day, now), rows: [row] });
  }
  if (untimed.length) out.days.push({ key: "later", label: "Scheduled", rows: untimed });
  out.finished.sort((a, b) => b.last_run - a.last_run);
  return out;
}

/** The trigger without the time the agenda already shows. */
export function cadence(trigger: string): string {
  const form = readTrigger(trigger);
  if (isEventTrigger(form.kind) || form.kind === "every") return triggerLabel(trigger);
  if (form.kind === "once") return "One-time follow-up";
  if (form.kind === "weekly") return `${WEEKDAYS.find((d) => d.value === form.day)?.label ?? form.day}s`;
  return form.kind === "weekdays" ? "Weekdays" : "Daily";
}

/** `in 38 min`, `in 3h`. Empty beyond a day. */
export function untilLabel(at: number, now = Date.now()): string {
  if (!at) return "";
  const min = Math.ceil((at - now) / 60_000);
  if (min <= 0) return "due now";
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  return min < 24 * 60 ? `in ${h}h` : "";
}

export function agoLabel(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const ago = formatRelativeAge(new Date(ms).toISOString(), now);
  return ago === "now" ? "just now" : `${ago} ago`;
}

export type RoutineState = { text: string; tone: "ok" | "err" | "warn" | "live" | "" };

export function routineState(row: CaptainRoutine, now = Date.now()): RoutineState | null {
  const status = row.last_status.trim();
  if (!status || status === "Watching") return null;
  const ago = agoLabel(row.last_run, now);
  if (status === "Running" || status === "Queued") return { text: status, tone: "live" };
  if (status === "Needs you") return { text: status, tone: "warn" };
  if (status === "Failed") return { text: ago ? `Failed ${ago}` : "Failed", tone: "err" };
  if (/^(Could not start|Can't check|Paused after)/.test(status)) return { text: status, tone: "err" };
  if (status.startsWith("Skipped:")) return { text: status, tone: "" };
  if (status === "Reported") return { text: ago ? `Reported ${ago}` : "Reported", tone: "ok" };
  return { text: ago ? `${status} ${ago}` : status, tone: "" };
}

// ---------- Memory ----------

export type MemoryGroup = { key: string; label: string; fresh: boolean; rows: CaptainMemory[] };

/** Newest first, under Today, Yesterday, This week, and Earlier. */
export function memoryGroups(memories: readonly CaptainMemory[], query = "", keep = "", now = Date.now()): MemoryGroup[] {
  const words = searchWords(query);
  const rows = memories
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => row.id === keep || matches(words, row.text))
    .sort((a, b) => (b.row.updated_at || 0) - (a.row.updated_at || 0) || b.i - a.i);
  const groups: MemoryGroup[] = [
    { key: "today", label: "Today", fresh: true, rows: [] },
    { key: "yesterday", label: "Yesterday", fresh: false, rows: [] },
    { key: "week", label: "This week", fresh: false, rows: [] },
    { key: "earlier", label: "Earlier", fresh: false, rows: [] },
  ];
  for (const { row } of rows) {
    const days = row.updated_at ? daysBetween(row.updated_at, now) : Infinity;
    groups[days <= 0 ? 0 : days === 1 ? 1 : days < 7 ? 2 : 3].rows.push(row);
  }
  return groups.filter((g) => g.rows.length);
}

/** Feed key of the latest place each memory was learned in chat. */
export function memorySources(items: readonly FeedItem[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of items) if (item.kind === "event" && item.event.type === "memory") out.set(item.event.id, item.key);
  return out;
}
