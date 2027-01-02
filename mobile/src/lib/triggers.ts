// Routine schedules, adapted from the desktop's captain-settings.ts.
// The host stores a fixed offset from UTC with each routine.

export type EventKind = "ci_failed" | "new_issue" | "new_pr" | "new_commit";
export type TriggerKind = "once" | "every" | "daily" | "weekdays" | "weekly" | EventKind;

export const TRIGGER_KINDS: { value: TriggerKind; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Every week" },
  { value: "every", label: "On an interval" },
  { value: "ci_failed", label: "When CI fails" },
  { value: "new_pr", label: "On a new pull request" },
  { value: "new_issue", label: "On a new issue" },
  { value: "new_commit", label: "On a new commit" },
];

export const WEEKDAYS = [
  { value: "mon", label: "Monday" },
  { value: "tue", label: "Tuesday" },
  { value: "wed", label: "Wednesday" },
  { value: "thu", label: "Thursday" },
  { value: "fri", label: "Friday" },
  { value: "sat", label: "Saturday" },
  { value: "sun", label: "Sunday" },
];

export const MIN_EVERY = 5;
export const MAX_EVERY = 7 * 24 * 60;
const MIN = 60000;
const DAY = 1440 * MIN;

/** `date` and `single` belong to one-time follow-ups. */
export type TriggerForm = { kind: TriggerKind; time: string; day: string; count: number; unit: "m" | "h"; date: string; single: boolean };

const two = (n: number) => String(n).padStart(2, "0");
export const dateKey = (y: number, m: number, d: number) => `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}`;
export const timeKey = (h: number, m: number) => `${two(h)}:${two(m)}`;

export const isOnceTrigger = (t: string) => t.trim().startsWith("once ");
export const isEventTrigger = (t: string): boolean => ["ci_failed", "new_issue", "new_pr", "new_commit"].includes(t.trim().replace(/^once /, ""));
/** Whether the trigger names a time of day, so its offset matters. */
export const isClockTrigger = (t: string) => /^(daily|weekdays|weekly|once \d)/.test(t.trim());

export function parseTime(t: string): { h: number; m: number } | null {
  const x = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!x) return null;
  const h = Number(x[1]);
  const m = Number(x[2]);
  return h < 24 && m < 60 ? { h, m } : null;
}

export function parseDate(d: string): { y: number; m: number; d: number } | null {
  const x = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(d);
  if (!x) return null;
  const [y, m, day] = [Number(x[1]), Number(x[2]), Number(x[3])];
  const at = new Date(Date.UTC(y, m - 1, day));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === day ? { y, m, d: day } : null;
}

export const localDate = (at: Date) => dateKey(at.getFullYear(), at.getMonth() + 1, at.getDate());
export const tomorrowDate = (now = new Date()) => localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));

export function addDays(d: string, n: number): string {
  const p = parseDate(d);
  if (!p) return d;
  const at = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return dateKey(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate());
}

export const blankTrigger = (now = new Date()): TriggerForm => ({ kind: "daily", time: "09:00", day: "mon", count: 1, unit: "h", date: tomorrowDate(now), single: false });

const clock = (t: string | undefined) => {
  const p = parseTime(t ?? "");
  return p ? timeKey(p.h, p.m) : null;
};

/** Null for a schedule this app doesn't know. */
export function readTrigger(trigger: string, now = new Date()): TriggerForm | null {
  const form = blankTrigger(now);
  const parts = trigger.trim().toLowerCase().replace(/ at /g, " ").split(/\s+/);
  const [head = "", a = "", b = ""] = parts;
  if (parts.length === 1 && isEventTrigger(head)) return { ...form, kind: head as EventKind };
  if (parts.length === 1 && head === "hourly") return { ...form, kind: "every" };
  if (head === "once") {
    if (parts.length === 2 && isEventTrigger(a)) return { ...form, kind: a as EventKind, single: true };
    const d = parseDate(a);
    const time = clock(b);
    return parts.length === 3 && d && time ? { ...form, kind: "once", date: dateKey(d.y, d.m, d.d), time } : null;
  }
  if ((head === "daily" || head === "weekdays") && parts.length === 2) {
    const time = clock(a);
    return time ? { ...form, kind: head, time } : null;
  }
  if (head === "weekly" && parts.length === 3) {
    const day = WEEKDAYS.find((w) => a.startsWith(w.value));
    const time = clock(b);
    return day && time ? { ...form, kind: "weekly", day: day.value, time } : null;
  }
  if (head === "every" && (parts.length === 2 || parts.length === 3)) {
    const x = /^(\d+)(m|mins?|minutes?|h|hrs?|hours?)$/.exec(a + b);
    if (x) return { ...form, kind: "every", count: Number(x[1]), unit: x[2][0] as "m" | "h" };
  }
  return null;
}

export const everyMinutes = (f: TriggerForm) => (Math.floor(f.count) || 0) * (f.unit === "h" ? 60 : 1);

/** Written the way the host stores it, so 60 minutes reads as one hour. */
export function writeTrigger(f: TriggerForm): string {
  if (f.kind === "once") return `once ${f.date} ${f.time}`;
  if (isEventTrigger(f.kind)) return f.single ? `once ${f.kind}` : f.kind;
  if (f.kind === "every") {
    const n = Math.max(1, everyMinutes(f));
    return n % 60 === 0 ? `every ${n / 60}h` : `every ${n}m`;
  }
  if (f.kind === "weekly") return `weekly ${f.day} ${f.time}`;
  return `${f.kind} ${f.time}`;
}

/** The wall clock of a one-time trigger, as if it were UTC. */
function wall(trigger: string): number | null {
  const [head, a = "", b = ""] = trigger.trim().split(/\s+/);
  const d = parseDate(a);
  const t = parseTime(b);
  return head === "once" && d && t ? Date.UTC(d.y, d.m - 1, d.d, t.h, t.m) : null;
}

const offsetAt = (at: number) => Math.max(-840, Math.min(840, Math.round(-new Date(at).getTimezoneOffset()))) || 0;

/** Minutes east of UTC to store with a trigger. A one-time run uses the offset on its own day. */
export function offsetFor(trigger: string, now = Date.now()): number {
  const w = wall(trigger);
  if (w === null) return offsetAt(now);
  const d = new Date(w);
  return offsetAt(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()).getTime());
}

/** When a trigger next fires, as the host computes it. 0 for events. */
export function nextRun(trigger: string, offset: number, now = Date.now()): number {
  const f = readTrigger(trigger);
  if (!f || isEventTrigger(f.kind)) return 0;
  if (f.kind === "every") return now + everyMinutes(f) * MIN;
  const shift = offset * MIN;
  if (f.kind === "once") return (wall(writeTrigger(f)) ?? 0) - shift;
  const t = parseTime(f.time)!;
  const local = now + shift;
  const midnight = Math.floor(local / DAY) * DAY;
  for (let i = 0; i <= 7; i++) {
    const at = midnight + i * DAY + (t.h * 60 + t.m) * MIN;
    const day = (new Date(at).getUTCDay() + 6) % 7;
    const fits = f.kind === "daily" || (f.kind === "weekdays" ? day < 5 : WEEKDAYS[day].value === f.day);
    if (fits && at > local) return at - shift;
  }
  return 0;
}

/** Why this schedule can't be saved, or "". */
export function triggerProblem(f: TriggerForm, now = Date.now()): string {
  if (isEventTrigger(f.kind)) return "";
  if (f.kind === "every") {
    const n = everyMinutes(f);
    return n < MIN_EVERY || n > MAX_EVERY ? "Pick an interval between 5 minutes and 7 days." : "";
  }
  if (!parseTime(f.time)) return "Pick a time.";
  if (f.kind === "once") {
    if (!parseDate(f.date)) return "Pick a date.";
    const t = writeTrigger(f);
    if (nextRun(t, offsetFor(t, now), now) <= now) return "That time has passed. Pick a later one.";
  }
  return "";
}

export function offsetLabel(offset: number): string {
  if (!offset) return "UTC";
  const a = Math.abs(offset);
  return `UTC${offset < 0 ? "−" : "+"}${Math.floor(a / 60)}${a % 60 ? `:${two(a % 60)}` : ""}`;
}

export function dateLabel(d: string, now = new Date()): string {
  const p = parseDate(d);
  if (!p) return d;
  const at = new Date(p.y, p.m - 1, p.d);
  if (d === localDate(now)) return "Today";
  if (d === tomorrowDate(now)) return "Tomorrow";
  return at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(p.y !== now.getFullYear() ? { year: "numeric" } : {}) });
}

export function triggerLabel(trigger: string, now = new Date()): string {
  const f = readTrigger(trigger, now);
  if (!f) return trigger || "No schedule";
  if (isEventTrigger(f.kind)) {
    const label = TRIGGER_KINDS.find((k) => k.value === f.kind)!.label;
    return f.single ? `Once, ${label[0].toLowerCase()}${label.slice(1)}` : label;
  }
  if (f.kind === "once") {
    const day = dateLabel(f.date, now);
    return `Once, ${day === "Today" || day === "Tomorrow" ? day.toLowerCase() : day} at ${f.time}`;
  }
  if (f.kind === "every") {
    const n = everyMinutes(f);
    const [count, unit] = n % 60 === 0 ? [n / 60, "hour"] : [n, "minute"];
    return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
  }
  if (f.kind === "weekly") return `${WEEKDAYS.find((w) => w.value === f.day)!.label}s at ${f.time}`;
  return `${f.kind === "weekdays" ? "Weekdays" : "Daily"} at ${f.time}`;
}

export type ZoneGap = { stored: string; here: string; /** The same moment on this phone's clock. */ local: string };

/** Set when a routine's clock differs from this phone's. */
export function zoneGap(trigger: string, offset: number, now = Date.now()): ZoneGap | null {
  if (!isClockTrigger(trigger)) return null;
  const here = offsetFor(trigger, now);
  if (here === offset) return null;
  const f = readTrigger(trigger);
  const t = f && parseTime(f.time);
  if (!f || !t) return null;
  const moved = t.h * 60 + t.m + (here - offset);
  const days = Math.floor(moved / 1440);
  const rest = moved - days * 1440;
  let local = timeKey(Math.floor(rest / 60), rest % 60);
  if (f.kind === "once") local = `${dateLabel(addDays(f.date, days), new Date(now))} at ${local}`;
  else if (days && f.kind === "weekly") {
    const i = WEEKDAYS.findIndex((w) => w.value === f.day);
    local = `${WEEKDAYS[(i + days + 7) % 7].label} at ${local}`;
  } else if (days && f.kind === "weekdays") local = `${local} the ${days > 0 ? "next" : "previous"} day`;
  return { stored: offsetLabel(offset), here: offsetLabel(here), local };
}

/** Weeks of a month for a calendar, Monday first. Null cells pad the edges. `m` is 1–12. */
export function monthGrid(y: number, m: number): (string | null)[][] {
  const lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
  const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells: (string | null)[] = [...Array<null>(lead).fill(null), ...Array.from({ length }, (_, i) => dateKey(y, m, i + 1))];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
}
