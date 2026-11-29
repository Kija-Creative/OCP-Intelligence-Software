import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { attend, book, makeClass, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addDays, addHours, addLocalDays } from "@/lib/time";
import { occupancyBy, occupancyHeatmap, occupancyOverview, upcomingClasses } from "@/modules/occupancy/service";

let db: Database;
let org: TestOrg;
beforeAll(async () => {
  db = await createTestDb();
  org = await makeOrg(db);

  const A = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -48), capacity: 10 }); // past
  for (let i = 0; i < 5; i++) await attend(db, { orgId: org.orgId, classId: A, memberId: await makeMember(db, org.orgId), locId: org.locId, occurredAt: addHours(NOW, -48) });
  await attend(db, { orgId: org.orgId, classId: A, memberId: await makeMember(db, org.orgId), locId: org.locId, status: "no_show", occurredAt: addHours(NOW, -48) });
  for (let i = 0; i < 2; i++) await book(db, { orgId: org.orgId, classId: A, memberId: await makeMember(db, org.orgId), locId: org.locId, status: "canceled" });

  const B = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -24), capacity: 8 }); // past, full
  for (let i = 0; i < 8; i++) await attend(db, { orgId: org.orgId, classId: B, memberId: await makeMember(db, org.orgId), locId: org.locId, occurredAt: addHours(NOW, -24), payment: i < 3 ? "class_pack" : "unlimited" });

  await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -30), capacity: 12, status: "canceled" }); // canceled: never in a denominator

  const D = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20), capacity: 10 }); // quiet upcoming
  for (let i = 0; i < 3; i++) await book(db, { orgId: org.orgId, classId: D, memberId: await makeMember(db, org.orgId), locId: org.locId });
  const E = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 30), capacity: 10 }); // nearly full
  for (let i = 0; i < 9; i++) await book(db, { orgId: org.orgId, classId: E, memberId: await makeMember(db, org.orgId), locId: org.locId });
  await book(db, { orgId: org.orgId, classId: E, memberId: await makeMember(db, org.orgId), locId: org.locId, status: "waitlisted" });
});
afterAll(async () => db.close());

const filters = () => ({ organizationId: org.orgId, from: addDays(NOW, -7), to: addDays(NOW, 7), now: NOW });

describe("occupancy overview", () => {
  it("pools reserved and attended occupancy over actual bookable capacity and excludes canceled classes", async () => {
    const o = await occupancyOverview(db, filters());
    expect(o).toMatchObject({ totalClasses: 5, canceledClasses: 1, completedClasses: 2, upcomingClasses: 2 });
    expect(o.reservedOccupancy).toBeCloseTo(26 / 38, 6); // (6+8+3+9) / (10+8+10+10); canceled class's 12 excluded
    expect(o.attendedOccupancy).toBeCloseTo(13 / 18, 6); // completed only: (5+8)/(10+8)
    expect(o.availableSpotsUpcoming).toBe(8);
    expect(o.noShowRate).toBeCloseTo(1 / 14, 6);
    expect(o.cancellationRate).toBeCloseTo(2 / 28, 6);
    expect(o.attendanceToReservationRatio).toBeCloseTo(13 / 14, 6);
  });

  it("reserved and attended occupancy are different measures", async () => {
    const o = await occupancyOverview(db, filters());
    expect(o.reservedOccupancy).not.toBeCloseTo(o.attendedOccupancy, 2);
  });

  it("respects bookable capacity (held spots are not counted as available)", async () => {
    const org2 = await makeOrg(db);
    const c = await makeClass(db, org2.orgId, org2.locId, { startsAt: addHours(NOW, 10), capacity: 10, bookable: 8 });
    for (let i = 0; i < 4; i++) await book(db, { orgId: org2.orgId, classId: c, memberId: await makeMember(db, org2.orgId), locId: org2.locId });
    const o = await occupancyOverview(db, { organizationId: org2.orgId, from: addDays(NOW, -1), to: addDays(NOW, 2), now: NOW });
    expect(o.reservedOccupancy).toBeCloseTo(0.5, 6);
    expect(o.availableSpotsUpcoming).toBe(4);
  });

  it("filters by membership type", async () => {
    const o = await occupancyOverview(db, { ...filters(), membershipType: "class_pack" });
    expect(o.reservedOccupancy).toBeCloseTo(3 / 38, 6);
  });

  it("an empty organization yields zeros, not NaN", async () => {
    const empty = await makeOrg(db);
    const o = await occupancyOverview(db, { organizationId: empty.orgId, from: addDays(NOW, -7), to: addDays(NOW, 7), now: NOW });
    expect(o).toMatchObject({ totalClasses: 0, reservedOccupancy: 0, attendedOccupancy: 0, noShowRate: 0, cancellationRate: 0 });
  });
});

describe("upcoming classes", () => {
  it("lists live fill, remaining spots and waitlist, soonest first, excluding canceled", async () => {
    const list = await upcomingClasses(db, { organizationId: org.orgId, now: NOW, withinHours: 48 });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ confirmed: 3, remaining: 7, waitlisted: 0 });
    expect(list[0].fillPct).toBeCloseTo(0.3, 6);
    expect(list[1]).toMatchObject({ confirmed: 9, remaining: 1, waitlisted: 1 });
    expect(list[0].hoursUntil).toBe(20);
  });

  it("restricts to a window", async () => {
    expect(await upcomingClasses(db, { organizationId: org.orgId, now: NOW, withinHours: 24 })).toHaveLength(1);
  });

  it("includes history for the same studio/weekday/hour when comparable classes exist", async () => {
    const o = await makeOrg(db);
    // Studio classes keep their LOCAL start time across the March DST change, so shift by local days.
    const slot = (weeksAgo: number) => addLocalDays(addHours(NOW, 20), -7 * weeksAgo, "America/Chicago");
    for (const w of [1, 2]) {
      const c = await makeClass(db, o.orgId, o.locId, { startsAt: slot(w), capacity: 10 });
      for (let i = 0; i < 8; i++) await book(db, { orgId: o.orgId, classId: c, memberId: await makeMember(db, o.orgId), locId: o.locId });
    }
    await makeClass(db, o.orgId, o.locId, { startsAt: addHours(NOW, 20), capacity: 10 });
    const [up] = await upcomingClasses(db, { organizationId: o.orgId, now: NOW, withinHours: 48 });
    expect(up.historicalFillPct).toBeCloseTo(0.8, 6);
  });
});

describe("heatmap and groupings", () => {
  it("builds weekday x hour cells from completed non-canceled classes in the organization's timezone", async () => {
    const cells = await occupancyHeatmap(db, filters());
    expect(cells.reduce((n, c) => n + c.classes, 0)).toBe(2);
    // 2026-03-09 16:00Z is Monday 11:00 CDT; 2026-03-10 16:00Z is Tuesday 11:00 CDT
    expect(cells.map((c) => `${c.dow}@${c.hour}`).sort()).toEqual(["1@11", "2@11"]);
    expect(cells.find((c) => c.dow === 2)!.reserved).toBeCloseTo(1, 6);
  });

  it("groups by location", async () => {
    const rows = await occupancyBy(db, filters(), "location");
    expect(rows).toHaveLength(1);
    expect(rows[0].classes).toBe(2);
    expect(rows[0].reserved).toBeCloseTo(14 / 18, 6);
  });

  it("is tenant scoped", async () => {
    const other = await makeOrg(db);
    const rows = await occupancyBy(db, { organizationId: other.orgId, from: addDays(NOW, -7), to: addDays(NOW, 7), now: NOW }, "location");
    expect(rows).toEqual([]);
  });
});
