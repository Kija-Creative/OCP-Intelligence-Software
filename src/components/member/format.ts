import { formatLocal } from "@/lib/time";

/** "Mar 11, 2026" in the organization's zone. */
export const fmtDate = (d: Date, tz: string) =>
  formatLocal(d, tz, { weekday: undefined, hour: undefined, minute: undefined, year: "numeric" });

/** "Mar 11" */
export const fmtDay = (d: Date, tz: string) =>
  formatLocal(d, tz, { weekday: undefined, hour: undefined, minute: undefined });

/** "Wed, Mar 11, 2:30 PM" */
export const fmtDateTime = (d: Date, tz: string) => formatLocal(d, tz);

/** "2:30 PM" */
export const fmtTime = (d: Date, tz: string) =>
  formatLocal(d, tz, { weekday: undefined, month: undefined, day: undefined });

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
