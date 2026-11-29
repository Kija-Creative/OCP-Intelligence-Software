import { describe, expect, it } from "vitest";
import { DEFAULT_OCCUPANCY_CONFIG as CFG } from "@/config/defaults";
import { buildWeekGrids } from "@/modules/reporting/week-grid";
import type { ClassListItem } from "@/modules/reporting/studio";

const TZ = "America/Chicago";
const NOW = new Date("2026-11-29T15:00:00Z"); // Sun 9:00 AM in Dallas

let n = 0;
function cls(over: Partial<ClassListItem> & { startsAt: Date }): ClassListItem {
  const confirmed = over.confirmed ?? 2;
  const bookable = over.bookableCapacity ?? 8;
  return {
    classId: `c${++n}`, locationId: "L1", locationName: "Studio A", className: "Reformer", classTypeId: null, instructorId: null, instructorName: null,
    hoursUntil: (over.startsAt.getTime() - NOW.getTime()) / 3_600_000, capacity: bookable, bookableCapacity: bookable, confirmed, waitlisted: 0,
    remaining: bookable - confirmed, fillPct: confirmed / bookable, historicalFillPct: null, recentCancellations: 0, canceledReservations: 0, attended: 0, noShow: 0,
    status: "scheduled", ...over,
  } as ClassListItem;
}
const at = (iso: string) => new Date(iso);

describe("buildWeekGrids", () => {
  it("makes one grid per studio (sorted by name) with a column for each day starting today", () => {
    const grids = buildWeekGrids([cls({ startsAt: at("2026-11-30T14:00:00Z"), locationId: "L2", locationName: "Studio B" }), cls({ startsAt: at("2026-11-30T14:00:00Z") })], CFG, TZ, NOW, 7);
    expect(grids.map((g) => g.name)).toEqual(["Studio A", "Studio B"]);
    expect(grids[0].days).toHaveLength(7);
    expect(grids[0].days[0].key).toBe("2026-11-29");
    expect(grids[0].days[6].key).toBe("2026-12-05");
    expect(grids[0].days.map((d) => d.label).slice(0, 2)).toEqual(["Sun, Nov 29", "Mon, Nov 30"]); // a date, never a clock time
  });

  it("puts a late-evening class on its local day, not the next UTC day", () => {
    const [g] = buildWeekGrids([cls({ startsAt: at("2026-11-30T05:30:00Z") })], CFG, TZ, NOW, 7); // Sun 11:30 PM Dallas
    expect(g.rows).toHaveLength(1);
    expect(g.rows[0].key).toBe("23:30");
    expect(g.rows[0].time).toBe("11:30 PM"); // a start time only: no weekday or date in the row label
    expect(g.rows[0].cells.findIndex(Boolean)).toBe(0);
  });

  it("merges classes sharing a start time and sums their spots", () => {
    const [g] = buildWeekGrids([cls({ startsAt: at("2026-12-01T14:00:00Z"), confirmed: 3, bookableCapacity: 8 }), cls({ startsAt: at("2026-12-01T14:00:00Z"), confirmed: 5, bookableCapacity: 6 })], CFG, TZ, NOW, 7);
    const cell = g.rows[0].cells[2]!;
    expect(cell).toMatchObject({ classes: 2, confirmed: 8, capacity: 14 });
    expect(cell.classIds).toHaveLength(2);
  });

  it("ignores canceled classes and classes outside the window", () => {
    const [g] = buildWeekGrids([
      cls({ startsAt: at("2026-12-01T14:00:00Z"), status: "canceled" }),
      cls({ startsAt: at("2026-12-20T14:00:00Z") }),
      cls({ startsAt: at("2026-12-02T14:00:00Z") }),
    ], CFG, TZ, NOW, 7);
    expect(g.classes).toBe(1);
  });

  it("marks quiet only inside the evaluation window and full when every spot is taken", () => {
    const soon = cls({ startsAt: at("2026-11-29T22:00:00Z"), confirmed: 1, bookableCapacity: 8 });     // 7 h away, 12% full
    const far = cls({ startsAt: at("2026-12-03T14:00:00Z"), confirmed: 1, bookableCapacity: 8 });      // days away: naturally under-booked
    const full = cls({ startsAt: at("2026-12-01T14:00:00Z"), confirmed: 8, bookableCapacity: 8 });
    const [g] = buildWeekGrids([soon, far, full], CFG, TZ, NOW, 7);
    const cell = (row: number, col: number) => g.rows[row].cells[col]!;
    expect(cell(g.rows.findIndex((r) => r.cells[0]), 0).state).toBe("quiet");
    expect(g.quiet).toBe(1);
    expect(g.rows.flatMap((r) => r.cells).find((c) => c?.classIds.includes(far.classId))!.state).toBe("ok");
    expect(g.rows.flatMap((r) => r.cells).find((c) => c?.classIds.includes(full.classId))!.state).toBe("full");
  });
});
