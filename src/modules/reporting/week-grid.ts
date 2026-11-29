import type { OccupancyConfig } from "@/config/defaults";
import { addLocalDays, formatLocal, localParts, startOfLocalDay } from "@/lib/time";
import { classBadges, type ClassListItem } from "./studio";

/**
 * "Week at a glance": for each studio, a grid of start times (rows) by day (columns) showing how full each class is, so a half-empty
 * slot is visible without reading a table. Pure (no I/O): it only arranges classes the list query already loaded, and the quiet rule
 * is the organization's own (`classBadges`), the same one the quiet-class campaign engine uses.
 */
export type CellState = "quiet" | "full" | "ok";
export interface GridCell { classIds: string[]; classes: number; confirmed: number; capacity: number; state: CellState }
export interface GridRow { key: string; time: string; cells: (GridCell | null)[] }
export interface GridDay { key: string; label: string }
export interface StudioGrid { locationId: string; name: string; days: GridDay[]; rows: GridRow[]; classes: number; quiet: number }

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date, tz: string) => { const p = localParts(d, tz); return `${p.year}-${pad(p.month)}-${pad(p.day)}`; };

export function buildWeekGrids(items: ClassListItem[], cfg: OccupancyConfig, tz: string, now: Date, dayCount: number): StudioGrid[] {
  const start = startOfLocalDay(now, tz);
  // formatLocal adds a weekday, date and clock time by default: pass undefined to drop the parts a label must not carry.
  const days: GridDay[] = Array.from({ length: Math.max(1, Math.min(14, dayCount)) }, (_, i) => {
    const d = addLocalDays(start, i, tz);
    return { key: dayKey(d, tz), label: formatLocal(d, tz, { hour: undefined, minute: undefined }) };
  });
  const col = new Map(days.map((d, i) => [d.key, i] as const));

  const byStudio = new Map<string, { name: string; items: ClassListItem[] }>();
  for (const c of items) {
    if (c.status === "canceled") continue;
    const g = byStudio.get(c.locationId) ?? { name: c.locationName, items: [] };
    g.items.push(c);
    byStudio.set(c.locationId, g);
  }

  return [...byStudio.entries()].map(([locationId, g]) => {
    const rows = new Map<string, { time: string; cells: (GridCell | null)[] }>();
    let classes = 0, quiet = 0;
    for (const c of g.items) {
      const ci = col.get(dayKey(c.startsAt, tz));
      if (ci === undefined) continue;
      const p = localParts(c.startsAt, tz);
      const key = `${pad(p.hour)}:${pad(p.minute)}`;
      const row = rows.get(key) ?? { time: formatLocal(c.startsAt, tz, { weekday: undefined, month: undefined, day: undefined }), cells: days.map(() => null) };
      const isQuiet = classBadges(c, cfg).some((b) => b.key === "quiet");
      const cell = row.cells[ci] ?? { classIds: [], classes: 0, confirmed: 0, capacity: 0, state: "ok" as CellState };
      cell.classIds.push(c.classId);
      cell.classes++; cell.confirmed += c.confirmed; cell.capacity += c.bookableCapacity;
      if (isQuiet) cell.state = "quiet";
      row.cells[ci] = cell;
      rows.set(key, row);
      classes++; if (isQuiet) quiet++;
    }
    for (const row of rows.values())
      for (const cell of row.cells) if (cell && cell.state !== "quiet" && cell.capacity > 0 && cell.confirmed >= cell.capacity) cell.state = "full";
    return {
      locationId, name: g.name, days, classes, quiet,
      rows: [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, r]) => ({ key, time: r.time, cells: r.cells })),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
