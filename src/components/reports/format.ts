import { formatLocal } from "@/lib/time";

/** Date only (e.g. "Mar 9, 2026") in the organization's time zone. */
export const fmtDate = (d: Date, tz: string) =>
  formatLocal(d, tz, { weekday: undefined, hour: undefined, minute: undefined, year: "numeric" });

/** Weekday, date and time in the organization's time zone. */
export const fmtDateTime = (d: Date, tz: string) => formatLocal(d, tz);

/** "5 h" or "2.3 days" from an hour count. */
export function fmtDuration(hours: number): string {
  const abs = Math.abs(hours);
  return abs >= 48 ? `${Math.round((abs / 24) * 10) / 10} days` : `${Math.round(abs * 10) / 10} h`;
}

/** "in 5 h" / "5 h ago" / "in 2.3 days" from a signed hour count. */
export const fmtHours = (h: number) => (h >= 0 ? `in ${fmtDuration(h)}` : `${fmtDuration(h)} ago`);

/** Whole-number percentage of a 0-1 ratio, or an en dash when there is nothing to measure. */
export const fmtPct = (x: number | null | undefined, digits = 0) => (x === null || x === undefined ? "–" : `${(x * 100).toFixed(digits)}%`);
