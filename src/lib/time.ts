/**
 * Timezone helpers built on Intl (no dependency). Storage is always UTC; these
 * convert to/from an organization's IANA zone (Dallas default: America/Chicago).
 */
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday .. 6 = Saturday */
  weekday: number;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function localParts(date: Date, tz: string): LocalParts {
  const m: Record<string, string> = {};
  for (const p of dtf(tz).formatToParts(date)) m[p.type] = p.value;
  return {
    year: Number(m.year),
    month: Number(m.month),
    day: Number(m.day),
    hour: Number(m.hour) % 24,
    minute: Number(m.minute),
    weekday: WEEKDAYS.indexOf(m.weekday),
  };
}

function offsetMs(date: Date, tz: string): number {
  const m: Record<string, string> = {};
  for (const x of dtf(tz).formatToParts(date)) m[x.type] = x.value;
  const asUtc = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour % 24, +m.minute, +m.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Converts a wall-clock time in `tz` to the corresponding UTC instant. */
export function zonedToUtc(y: number, month: number, d: number, h: number, mi: number, tz: string): Date {
  const wall = Date.UTC(y, month - 1, d, h, mi);
  let utc = wall;
  for (let i = 0; i < 3; i++) utc = wall - offsetMs(new Date(utc), tz);
  return new Date(utc);
}

export function startOfLocalDay(date: Date, tz: string): Date {
  const p = localParts(date, tz);
  return zonedToUtc(p.year, p.month, p.day, 0, 0, tz);
}

/** Monday 00:00 local of the week containing `date`. */
export function startOfLocalWeek(date: Date, tz: string): Date {
  const p = localParts(date, tz);
  const daysSinceMonday = (p.weekday + 6) % 7;
  return zonedToUtc(p.year, p.month, p.day - daysSinceMonday, 0, 0, tz);
}

export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
export const addHours = (d: Date, n: number) => new Date(d.getTime() + n * 3_600_000);
export const addMinutes = (d: Date, n: number) => new Date(d.getTime() + n * 60_000);
export const hoursBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 3_600_000;
export const daysBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 86_400_000;

/** Calendar-day shift in local time (DST-safe, unlike adding 24h). */
export function addLocalDays(date: Date, n: number, tz: string): Date {
  const p = localParts(date, tz);
  return zonedToUtc(p.year, p.month, p.day + n, p.hour, p.minute, tz);
}

export function formatLocal(date: Date, tz: string, opts: Intl.DateTimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...opts,
  }).format(date);
}

export const isoDate = (d: Date) => d.toISOString().slice(0, 10);
