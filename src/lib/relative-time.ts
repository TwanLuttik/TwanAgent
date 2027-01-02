export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

// Building a formatter per call is slow, and every reply on screen asks for one.
let clockFormat: Intl.DateTimeFormat | null = null;

/** Local clock time for a finished reply, such as `3:04 PM`. */
export function formatMessageTime(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  clockFormat ??= new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
  return clockFormat.format(then);
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();

function dateFormat(name: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let format = dateFormats.get(name);
  if (!format) dateFormats.set(name, (format = new Intl.DateTimeFormat([], options)));
  return format;
}

/** `Date#toLocaleString`, without building a formatter each time. */
export function formatFullStamp(at: string | number): string {
  const then = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(then)) return new Date(then).toLocaleString();
  return dateFormat("full", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).format(then);
}

/** `Monday`, or `M` when narrow. */
export function formatWeekday(at: Date | number, narrow = false): string {
  return dateFormat(narrow ? "narrow" : "weekday", { weekday: narrow ? "narrow" : "long" }).format(at);
}

/** `Mar 4`, with the year when asked. */
export function formatDay(at: Date | number, year = false): string {
  return dateFormat(year ? "day-year" : "day", year ? { month: "short", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" }).format(at);
}

const stamps = new Map<string, number>();

/** `Date.parse` for lists that sort the same timestamps again and again. */
export function parsedStamp(iso: string | undefined): number {
  if (!iso) return Number.NaN;
  let value = stamps.get(iso);
  if (value === undefined) {
    if (stamps.size > 5000) stamps.clear();
    value = Date.parse(iso);
    stamps.set(iso, value);
  }
  return value;
}

/** How long until the compact age label (`now`, `5m`, `2h`) can change. */
export function relativeAgeTickMs(iso: string, nowMs = Date.now()): number {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return 60_000;
  const sec = Math.max(0, Math.floor(Math.max(0, nowMs - then) / 1000));
  if (sec < 60) return Math.max(1000, (60 - sec) * 1000);
  if (sec < 3600) return Math.max(1000, (60 - (sec % 60)) * 1000);
  if (sec < 86_400) return Math.max(1000, (3600 - (sec % 3600)) * 1000);
  return 3_600_000;
}

export function formatRelativeAge(iso: string, nowMs = Date.now()): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const delta = Math.max(0, nowMs - then);
  const sec = Math.floor(delta / 1000);
  if (sec < 60) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d`;
  const week = Math.floor(day / 7);
  if (day < 30) return `${week}w`;
  const month = Math.floor(day / 30);
  if (day < 365) return `${month}mo`;
  return `${Math.floor(day / 365)}y`;
}
