import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { html, makeStaffContext, thrownDigest } from "./reporting-page-harness";
import { hasPermission, type Permission } from "@/lib/auth/permissions";
import type { StaffContext } from "@/lib/context";
import { attend, book, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { addDays, addHours, zonedToUtc } from "@/lib/time";
import { DEFAULT_OCCUPANCY_CONFIG } from "@/config/defaults";
import { occupancyBy, occupancyHeatmap, occupancyOverview, upcomingClasses } from "@/modules/occupancy/service";
import {
  classBadges, classInvestigation, classList, leadTimeBuckets, loadFilterOptions, studioAnalytics, studioCampaigns, studioSummaries, weeklyTrend,
} from "@/modules/reporting/studio";

// Page tests: the real pages run against the test database; only cookie/redirect plumbing is replaced.
const pageState = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/context", async (orig) => ({
  ...(await orig<typeof import("@/lib/context")>()),
  staffContext: async (permission?: Permission) => {
    const c = pageState.ctx as StaffContext;
    if (permission && !hasPermission(c.session.role, permission)) throw new Error("FORBIDDEN");
    return c;
  },
}));

const TZ = "America/Chicago";
let db: Database;
let A: TestOrg;
let B: TestOrg;
let instrA: string, instrB: string, typeA: string, typeB: string;
let pastA1: string, pastA2: string, upQuiet: string, upNearly: string, upFullB: string, canceledClass: string, slotHistoryClass: string;
let pastB1: string;
let bClassOfOtherOrg: string;

const newInstructor = async (orgId: string, name: string) => {
  const id = randomUUID();
  await db.query("insert into instructors (id, organization_id, source, external_id, name) values ($1,$2,'test',$3,$4)", [id, orgId, `i-${id}`, name]);
  return id;
};
const setInstructor = (classId: string, instructorId: string) => db.query("update classes set instructor_id = $2 where id = $1", [classId, instructorId]);
const staff = (userId: string): Actor => ({ kind: "staff", userId });

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);
  instrA = await newInstructor(A.orgId, "Alex R.");
  instrB = await newInstructor(A.orgId, "Jordan T.");
  typeA = await makeClassType(db, A.orgId, "Signature Reformer");
  typeB = await makeClassType(db, A.orgId, "Reformer Burn");

  // Studio A, past, Monday: 6 check-ins (one unverified), 1 no-show, 1 canceled + 1 late-canceled booking.
  pastA1 = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, -48), capacity: 10, classTypeId: typeA });
  await setInstructor(pastA1, instrA);
  for (let i = 0; i < 5; i++) await attend(db, { orgId: A.orgId, classId: pastA1, memberId: await makeMember(db, A.orgId, { first: `Roster${i}` }), locId: A.locId, occurredAt: addHours(NOW, -48) });
  await attend(db, { orgId: A.orgId, classId: pastA1, memberId: await makeMember(db, A.orgId), locId: A.locId, verified: false, occurredAt: addHours(NOW, -48) });
  await attend(db, { orgId: A.orgId, classId: pastA1, memberId: await makeMember(db, A.orgId), locId: A.locId, status: "no_show", occurredAt: addHours(NOW, -48) });
  await book(db, { orgId: A.orgId, classId: pastA1, memberId: await makeMember(db, A.orgId), locId: A.locId, status: "canceled" });
  await book(db, { orgId: A.orgId, classId: pastA1, memberId: await makeMember(db, A.orgId), locId: A.locId, status: "late_canceled" });

  // Studio A, past, Tuesday: full, 3 on class packs.
  pastA2 = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, -24), capacity: 8, classTypeId: typeB });
  await setInstructor(pastA2, instrB);
  for (let i = 0; i < 8; i++) await attend(db, { orgId: A.orgId, classId: pastA2, memberId: await makeMember(db, A.orgId), locId: A.locId, occurredAt: addHours(NOW, -24), payment: i < 3 ? "class_pack" : "unlimited" });

  canceledClass = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, -30), capacity: 12, status: "canceled", classTypeId: typeA });

  // Same slot a week earlier as the quiet upcoming class: Thursday 07:00 local, 6 of 10 attended.
  const quietStart = zonedToUtc(2026, 3, 12, 7, 0, TZ);
  slotHistoryClass = await makeClass(db, A.orgId, A.locId, { startsAt: zonedToUtc(2026, 3, 5, 7, 0, TZ), capacity: 10, classTypeId: typeA });
  for (let i = 0; i < 6; i++) await attend(db, { orgId: A.orgId, classId: slotHistoryClass, memberId: await makeMember(db, A.orgId), locId: A.locId, occurredAt: zonedToUtc(2026, 3, 5, 7, 0, TZ) });

  // Studio A, upcoming: quiet (3/10) and nearly full (9/10 + waitlist). One recent cancellation on the quiet class.
  upQuiet = await makeClass(db, A.orgId, A.locId, { startsAt: quietStart, capacity: 10, classTypeId: typeA });
  await setInstructor(upQuiet, instrA);
  for (let i = 0; i < 3; i++) await book(db, { orgId: A.orgId, classId: upQuiet, memberId: await makeMember(db, A.orgId), locId: A.locId });
  const recentCancel = await book(db, { orgId: A.orgId, classId: upQuiet, memberId: await makeMember(db, A.orgId), locId: A.locId, status: "canceled" });
  await db.query("update reservations set canceled_at = $2 where id = $1", [recentCancel, addHours(NOW, -2).toISOString()]);
  upNearly = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, 30), capacity: 10, classTypeId: typeB });
  await setInstructor(upNearly, instrB);
  for (let i = 0; i < 9; i++) await book(db, { orgId: A.orgId, classId: upNearly, memberId: await makeMember(db, A.orgId), locId: A.locId });
  await book(db, { orgId: A.orgId, classId: upNearly, memberId: await makeMember(db, A.orgId), locId: A.locId, status: "waitlisted" });

  // Studio B: one held class and one full upcoming class.
  pastB1 = await makeClass(db, A.orgId, A.locId2, { startsAt: addHours(NOW, -36), capacity: 6 });
  for (let i = 0; i < 3; i++) await attend(db, { orgId: A.orgId, classId: pastB1, memberId: await makeMember(db, A.orgId), locId: A.locId2, occurredAt: addHours(NOW, -36) });
  upFullB = await makeClass(db, A.orgId, A.locId2, { startsAt: addHours(NOW, 10), capacity: 6 });
  for (let i = 0; i < 6; i++) await book(db, { orgId: A.orgId, classId: upFullB, memberId: await makeMember(db, A.orgId), locId: A.locId2 });

  // Another tenant with its own classes.
  bClassOfOtherOrg = await makeClass(db, B.orgId, B.locId, { startsAt: addHours(NOW, -24), capacity: 10 });
  await attend(db, { orgId: B.orgId, classId: bClassOfOtherOrg, memberId: await makeMember(db, B.orgId), locId: B.locId, occurredAt: addHours(NOW, -24) });
  await makeClass(db, B.orgId, B.locId, { startsAt: addHours(NOW, 12), capacity: 10 });
});
afterAll(async () => db.close());

const range = () => ({ from: addDays(NOW, -14), to: addDays(NOW, 14), now: NOW });

describe("studio summaries", () => {
  it("one row per studio, equal to occupancyOverview computed for that studio alone", async () => {
    const rows = await studioSummaries(db, { organizationId: A.orgId, ...range() });
    expect(rows.map((r) => r.name)).toEqual(["Studio a", "Studio b"]);
    for (const r of rows) {
      const o = await occupancyOverview(db, { organizationId: A.orgId, ...range(), locationIds: [r.locationId] });
      expect(r.reservedOccupancy).toBeCloseTo(o.reservedOccupancy, 9);
      expect(r.attendedOccupancy).toBeCloseTo(o.attendedOccupancy, 9);
      expect(r.cancellationRate).toBeCloseTo(o.cancellationRate, 9);
      expect(r.noShowRate).toBeCloseTo(o.noShowRate, 9);
      expect(r.openSpotsAhead).toBe(o.availableSpotsUpcoming);
      expect(r.classesHeld).toBe(o.completedClasses);
      expect(r.classesUpcoming).toBe(o.upcomingClasses);
      expect(r.classesCanceled).toBe(o.canceledClasses);
    }
  });

  it("counts held classes, excludes the canceled class from occupancy and reports open spots ahead", async () => {
    const [a, b] = await studioSummaries(db, { organizationId: A.orgId, ...range() });
    expect(a).toMatchObject({ classesHeld: 3, classesUpcoming: 2, classesCanceled: 1, openSpotsAhead: 8 }); // quiet 7 + nearly full 1
    expect(b).toMatchObject({ classesHeld: 1, classesUpcoming: 1, openSpotsAhead: 0 });
    expect(b.attendedOccupancy).toBeCloseTo(3 / 6, 9);
  });

  it("includes a studio with no classes (zeros, not NaN) and respects the membership filter", async () => {
    const empty = await makeOrg(db);
    const rows = await studioSummaries(db, { organizationId: empty.orgId, ...range() });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ classesHeld: 0, reservedOccupancy: 0, attendedOccupancy: 0, cancellationRate: 0, noShowRate: 0 });
    const packs = await studioSummaries(db, { organizationId: A.orgId, ...range(), membershipType: "class_pack", locationIds: [A.locId] });
    expect(packs).toHaveLength(1);
    expect(packs[0].reservedOccupancy).toBeGreaterThan(0);
    expect(packs[0].reservedOccupancy).toBeLessThan(0.2);
  });
});

describe("studio analytics (fast single-pass) equals the occupancy module", () => {
  const same = (a: unknown[], b: unknown[], keyOf: (x: never) => string) => {
    const sort = <T,>(xs: T[]) => [...xs].sort((x, y) => keyOf(x as never).localeCompare(keyOf(y as never)));
    expect(sort(a)).toEqual(sort(b));
  };
  type Extra = Partial<Parameters<typeof occupancyOverview>[1]>;
  // Resolved inside the test: the fixtures only exist once beforeAll has run.
  const scopeFor: Record<string, () => Extra> = {
    "all studios": () => ({}),
    "studio A": () => ({ locationIds: [A.locId] }),
    "studio B": () => ({ locationIds: [A.locId2] }),
    "class type filter": () => ({ classTypeId: typeB }),
    "instructor filter": () => ({ instructorId: instrA, locationIds: [A.locId] }),
    "membership filter": () => ({ membershipType: "class_pack" }),
  };
  it.each(Object.keys(scopeFor))("overview, heatmap and every breakdown match (%s)", async (name) => {
    const f = { organizationId: A.orgId, ...range(), ...scopeFor[name]() };
    const mine = await studioAnalytics(db, f);
    const { avgLeadHours, ...overview } = await occupancyOverview(db, f);
    void avgLeadHours;
    expect(mine.overview).toEqual(overview);
    same(mine.heatmap, await occupancyHeatmap(db, f), (c: { dow: number; hour: number }) => `${c.dow}:${c.hour}`);
    same(mine.byHour, await occupancyBy(db, f, "hour"), (g: { key: string }) => g.key.padStart(3, "0"));
    same(mine.byWeekday, await occupancyBy(db, f, "weekday"), (g: { key: string }) => g.key);
    same(mine.byInstructor, await occupancyBy(db, f, "instructor"), (g: { key: string }) => g.key);
    same(mine.byClassType, await occupancyBy(db, f, "class_type"), (g: { key: string }) => g.key);
  });

  it("returns weekday and hour groups in numeric order and instructor groups best-first; an empty org is all zeros", async () => {
    const mine = await studioAnalytics(db, { organizationId: A.orgId, ...range() });
    const hours = mine.byHour.map((g) => Number(g.key));
    expect(hours).toEqual([...hours].sort((x, y) => x - y));
    const days = mine.byWeekday.map((g) => Number(g.key));
    expect(days).toEqual([...days].sort((x, y) => x - y));
    expect(mine.byInstructor.map((g) => g.reserved)).toEqual([...mine.byInstructor.map((g) => g.reserved)].sort((x, y) => y - x));
    const empty = await studioAnalytics(db, { organizationId: randomUUID(), ...range() });
    expect(empty.overview).toMatchObject({ totalClasses: 0, reservedOccupancy: 0, attendedOccupancy: 0, cancellationRate: 0, noShowRate: 0 });
    expect(empty.heatmap).toEqual([]);
    expect(empty.byInstructor).toEqual([]);
  });

  it("respects row-level security: a manager's analytics only cover their studio", async () => {
    const asManager = await withActor(db, staff(A.users.manager), (tx) => studioAnalytics(tx, { organizationId: A.orgId, ...range() }));
    const direct = await studioAnalytics(db, { organizationId: A.orgId, ...range(), locationIds: [A.locId] });
    expect(asManager).toEqual(direct);
    const other = await withActor(db, staff(B.users.owner), (tx) => studioAnalytics(tx, { organizationId: A.orgId, ...range() }));
    expect(other.overview.totalClasses).toBe(0);
  });
});

describe("weekly trend", () => {
  it("pools held classes per local week, snaps the first week to Monday and flags the current week as partial", async () => {
    const T = await makeOrg(db);
    // Week of Mon Feb 23: Tue Feb 24 class is before `from` (14 days back = Feb 25) but inside the snapped week.
    const w0 = await makeClass(db, T.orgId, T.locId, { startsAt: addDays(NOW, -15), capacity: 10 });
    for (let i = 0; i < 2; i++) await attend(db, { orgId: T.orgId, classId: w0, memberId: await makeMember(db, T.orgId), locId: T.locId, occurredAt: addDays(NOW, -15) });
    // Week of Mon Mar 2: two classes, pooled over 20 spots (4 + 5 reserved incl. a no-show, 5 + 3 attended).
    const w1a = await makeClass(db, T.orgId, T.locId, { startsAt: addDays(NOW, -8), capacity: 10 });
    for (let i = 0; i < 5; i++) await attend(db, { orgId: T.orgId, classId: w1a, memberId: await makeMember(db, T.orgId), locId: T.locId, occurredAt: addDays(NOW, -8) });
    const w1b = await makeClass(db, T.orgId, T.locId, { startsAt: addDays(NOW, -9), capacity: 10 });
    for (let i = 0; i < 3; i++) await attend(db, { orgId: T.orgId, classId: w1b, memberId: await makeMember(db, T.orgId), locId: T.locId, occurredAt: addDays(NOW, -9) });
    await attend(db, { orgId: T.orgId, classId: w1b, memberId: await makeMember(db, T.orgId), locId: T.locId, status: "no_show", occurredAt: addDays(NOW, -9) });
    // Current week (Mar 9): one held class, a canceled class and a future class (neither belongs in the trend).
    const w2 = await makeClass(db, T.orgId, T.locId, { startsAt: addHours(NOW, -24), capacity: 8 });
    for (let i = 0; i < 8; i++) await attend(db, { orgId: T.orgId, classId: w2, memberId: await makeMember(db, T.orgId), locId: T.locId, occurredAt: addHours(NOW, -24) });
    await makeClass(db, T.orgId, T.locId, { startsAt: addHours(NOW, -20), capacity: 10, status: "canceled" });
    const future = await makeClass(db, T.orgId, T.locId, { startsAt: addHours(NOW, 5), capacity: 10 });
    await book(db, { orgId: T.orgId, classId: future, memberId: await makeMember(db, T.orgId), locId: T.locId });
    // Too old: before the snapped week.
    await makeClass(db, T.orgId, T.locId, { startsAt: addDays(NOW, -30), capacity: 10 });

    const trend = await weeklyTrend(db, { organizationId: T.orgId, from: addDays(NOW, -14), to: addDays(NOW, 14), now: NOW });
    expect(trend.map((t) => t.weekStart)).toEqual(["2026-02-23", "2026-03-02", "2026-03-09"]);
    expect(trend[0]).toMatchObject({ classes: 1, partial: false });
    expect(trend[0].reserved).toBeCloseTo(0.2, 9);
    expect(trend[1]).toMatchObject({ classes: 2, partial: false });
    expect(trend[1].reserved).toBeCloseTo(9 / 20, 9);
    expect(trend[1].attended).toBeCloseTo(8 / 20, 9);
    expect(trend[2]).toMatchObject({ classes: 1, partial: true });
    expect(trend[2].reserved).toBeCloseTo(1, 9);
  });

  it("applies instructor and class type filters and never leaks another tenant", async () => {
    const t = await weeklyTrend(db, { organizationId: A.orgId, from: addDays(NOW, -14), to: addDays(NOW, 14), now: NOW, classTypeId: typeB, locationIds: [A.locId] });
    expect(t).toHaveLength(1);
    expect(t[0].classes).toBe(1); // pastA2 only
    const byInstr = await weeklyTrend(db, { organizationId: A.orgId, from: addDays(NOW, -14), to: addDays(NOW, 14), now: NOW, instructorId: instrA, locationIds: [A.locId] });
    expect(byInstr.reduce((s, x) => s + x.classes, 0)).toBe(1); // pastA1 (the slot-history class has no instructor)
    expect(await weeklyTrend(db, { organizationId: randomUUID(), from: addDays(NOW, -14), to: addDays(NOW, 14), now: NOW })).toEqual([]);
  });
});

describe("booking lead time", () => {
  it("buckets confirmed reservations of held, non-canceled classes and reports the median", async () => {
    const L = await makeOrg(db);
    const cls = await makeClass(db, L.orgId, L.locId, { startsAt: addHours(NOW, -24), capacity: 20 });
    const start = addHours(NOW, -24);
    const lead = async (hoursBefore: number, status = "confirmed") =>
      book(db, { orgId: L.orgId, classId: cls, memberId: await makeMember(db, L.orgId), locId: L.locId, status, bookedAt: addHours(start, -hoursBefore) });
    await lead(1); await lead(5); await lead(30); await lead(30); await lead(200); await lead(-0.2); // booked 12 minutes after start
    await lead(2, "canceled"); // canceled reservation: not counted
    const future = await makeClass(db, L.orgId, L.locId, { startsAt: addHours(NOW, 6), capacity: 10 });
    await book(db, { orgId: L.orgId, classId: future, memberId: await makeMember(db, L.orgId), locId: L.locId, bookedAt: addHours(NOW, -1) }); // upcoming class: excluded
    const canceledCls = await makeClass(db, L.orgId, L.locId, { startsAt: addHours(NOW, -10), capacity: 10, status: "canceled" });
    await book(db, { orgId: L.orgId, classId: canceledCls, memberId: await makeMember(db, L.orgId), locId: L.locId }); // canceled class: excluded

    const d = await leadTimeBuckets(db, { organizationId: L.orgId, ...range() });
    expect(d.total).toBe(6);
    expect(Object.fromEntries(d.buckets.map((b) => [b.key, b.count]))).toEqual({
      after_start: 1, lt_3h: 1, "3_12h": 1, "12_24h": 0, "1_2d": 2, "2_4d": 0, "4_7d": 0, "7d_plus": 1,
    });
    expect(d.buckets.reduce((s, b) => s + b.share, 0)).toBeCloseTo(1, 9);
    expect(d.medianHours).toBe(17.5);
  });

  it("an empty range yields zeros and a null median (no NaN), and filters by membership type", async () => {
    const empty = await leadTimeBuckets(db, { organizationId: randomUUID(), ...range() });
    expect(empty.total).toBe(0);
    expect(empty.medianHours).toBeNull();
    expect(empty.buckets.every((b) => b.count === 0 && b.share === 0)).toBe(true);
    const packs = await leadTimeBuckets(db, { organizationId: A.orgId, ...range(), membershipType: "class_pack" });
    expect(packs.total).toBe(3);
  });
});

describe("class list", () => {
  it("upcoming list agrees with the occupancy module (fill, remaining, history, recent cancellations)", async () => {
    const mine = await classList(db, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7 });
    const theirs = await upcomingClasses(db, { organizationId: A.orgId, now: NOW, withinHours: 7 * 24 });
    expect(mine.truncated).toBe(false);
    expect(mine.items.map((c) => c.classId)).toEqual(theirs.map((c) => c.classId));
    for (const [i, c] of mine.items.entries()) {
      expect(c.confirmed).toBe(theirs[i].confirmed);
      expect(c.remaining).toBe(theirs[i].remaining);
      expect(c.waitlisted).toBe(theirs[i].waitlisted);
      expect(c.recentCancellations).toBe(theirs[i].recentCancellations);
      expect(c.fillPct).toBeCloseTo(theirs[i].fillPct, 9);
      expect(c.historicalFillPct === null ? null : c.historicalFillPct).toEqual(theirs[i].historicalFillPct);
    }
    const quiet = mine.items.find((c) => c.classId === upQuiet)!;
    expect(quiet.historicalFillPct).toBeCloseTo(0.6, 9); // the Thursday 07:00 slot a week earlier
    expect(quiet.recentCancellations).toBe(1);
    expect(quiet.hoursUntil).toBeCloseTo(20, 0);
  });

  it("filters by studio, instructor and class type", async () => {
    const byStudio = await classList(db, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7, locationIds: [A.locId2] });
    expect(byStudio.items.map((c) => c.classId)).toEqual([upFullB]);
    const byInstr = await classList(db, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7, instructorId: instrB });
    expect(byInstr.items.map((c) => c.classId)).toEqual([upNearly]);
    const byType = await classList(db, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7, classTypeId: typeA });
    expect(byType.items.map((c) => c.classId)).toEqual([upQuiet]);
  });

  it("past mode lists held classes newest first with attendance and excludes canceled classes unless asked", async () => {
    const past = await classList(db, { organizationId: A.orgId, now: NOW, direction: "past", days: 7 });
    expect(past.items.map((c) => c.classId)).toEqual([pastA2, pastB1, pastA1, slotHistoryClass]); // newest first
    const a1 = past.items.find((c) => c.classId === pastA1)!;
    expect(a1).toMatchObject({ attended: 6, noShow: 1, canceledReservations: 2, confirmed: 7, status: "completed" });
    expect(a1.hoursUntil).toBeCloseTo(-48, 0);
    expect(past.items.some((c) => c.classId === canceledClass)).toBe(false);
    const withCanceled = await classList(db, { organizationId: A.orgId, now: NOW, direction: "past", days: 7, includeCanceled: true });
    expect(withCanceled.items.find((c) => c.classId === canceledClass)?.status).toBe("canceled");
  });

  it("history for a past class only uses classes before it, and a limit sets the truncated flag", async () => {
    const past = await classList(db, { organizationId: A.orgId, now: NOW, direction: "past", days: 14, locationIds: [A.locId] });
    // pastA1 is Monday 11:00; nothing earlier at that slot -> no history. The Thursday class history is itself (none before).
    expect(past.items.find((c) => c.classId === pastA1)?.historicalFillPct).toBeNull();
    const limited = await classList(db, { organizationId: A.orgId, now: NOW, direction: "past", days: 14, limit: 2 });
    expect(limited.items).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it("never returns another tenant's classes", async () => {
    const mine = await classList(db, { organizationId: A.orgId, now: NOW, direction: "past", days: 30, includeCanceled: true });
    expect(mine.items.some((c) => c.classId === bClassOfOtherOrg)).toBe(false);
    const theirs = await classList(db, { organizationId: B.orgId, now: NOW, direction: "past", days: 30 });
    expect(theirs.items.map((c) => c.classId)).toEqual([bClassOfOtherOrg]);
  });
});

describe("class badges", () => {
  const cfg = DEFAULT_OCCUPANCY_CONFIG;
  const base = { status: "scheduled", bookableCapacity: 10 };
  it("derives Quiet / Nearly full / Full / Canceled from the organization's configured thresholds", () => {
    expect(classBadges({ ...base, fillPct: 0.3, remaining: 7 }, cfg).map((b) => b.key)).toEqual(["quiet"]);
    expect(classBadges({ ...base, fillPct: 0.9, remaining: 1 }, cfg).map((b) => b.key)).toEqual(["nearly_full"]);
    expect(classBadges({ ...base, fillPct: 1, remaining: 0 }, cfg).map((b) => b.key)).toEqual(["full"]);
    expect(classBadges({ ...base, fillPct: 0.7, remaining: 3 }, cfg)).toEqual([]);
    expect(classBadges({ ...base, status: "canceled", fillPct: 0, remaining: 10 }, cfg).map((b) => b.key)).toEqual(["canceled"]);
    expect(classBadges({ ...base, status: "completed", fillPct: 0.1, remaining: 9 }, cfg)).toEqual([]);
  });
  it("a quiet class needs enough open spots, and thresholds come from config", () => {
    expect(classBadges({ status: "scheduled", bookableCapacity: 2, fillPct: 0.5, remaining: 1 }, cfg)).toEqual([]);
    const strict = { ...cfg, lowOccupancyThreshold: 0.9 };
    expect(classBadges({ ...base, fillPct: 0.7, remaining: 3 }, strict).map((b) => b.key)).toEqual(["quiet"]);
  });
});

describe("class investigation", () => {
  it("reports bookable vs total capacity, reservation statuses, attendance and cancellation timing for a held class", async () => {
    const c = (await classInvestigation(db, { organizationId: A.orgId, classId: pastA1, now: NOW, includeRoster: false }))!;
    expect(c).toMatchObject({ locationName: "Studio a", className: "Signature Reformer", instructorName: "Alex R.", status: "completed", capacity: 10, bookableCapacity: 10, heldSpots: 0 });
    expect(c.reservations).toEqual({ confirmed: 7, waitlisted: 0, canceled: 1, lateCanceled: 1 });
    expect(c.attendance).toEqual({ checkedIn: 6, checkedInVerified: 5, noShow: 1, notRecorded: 0 });
    expect(c.fillPct).toBeCloseTo(0.7, 9);
    expect(c.attendedPct).toBeCloseTo(0.6, 9);
    // Both cancellations were made 12 hours before the start.
    expect(c.cancellationTiming.total).toBe(2);
    expect(c.cancellationTiming.buckets.find((b) => b.key === "12_24h")?.count).toBe(2);
    expect(c.roster).toEqual([]); // roster is only loaded for members.view holders
  });

  it("compares an upcoming class with the same slot in earlier weeks and loads the roster on request", async () => {
    const c = (await classInvestigation(db, { organizationId: A.orgId, classId: upQuiet, now: NOW, includeRoster: true }))!;
    expect(c.history.classes).toBe(1);
    expect(c.history.reservedOccupancy).toBeCloseTo(0.6, 9);
    expect(c.history.attendedOccupancy).toBeCloseTo(0.6, 9);
    expect(c.history.recent[0].classId).toBe(slotHistoryClass);
    expect(c.reservations.confirmed).toBe(3);
    expect(c.roster).toHaveLength(4);
    expect(c.roster.slice(0, 3).every((r) => r.status === "confirmed")).toBe(true);
    expect(c.roster[3].status).toBe("canceled");
    expect(c.hoursUntil).toBeCloseTo(20, 0);
  });

  it("shows held spots when bookable capacity is below capacity, and an unknown class is null", async () => {
    const held = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, 40), capacity: 10, bookable: 8 });
    const c = (await classInvestigation(db, { organizationId: A.orgId, classId: held, now: NOW, includeRoster: false }))!;
    expect(c).toMatchObject({ capacity: 10, bookableCapacity: 8, heldSpots: 2, fillPct: 0 });
    expect(await classInvestigation(db, { organizationId: A.orgId, classId: randomUUID(), now: NOW, includeRoster: false })).toBeNull();
  });

  it("does not expose another tenant's class even with its id", async () => {
    expect(await classInvestigation(db, { organizationId: A.orgId, classId: bClassOfOtherOrg, now: NOW, includeRoster: true })).toBeNull();
    expect(await classInvestigation(db, { organizationId: B.orgId, classId: pastA1, now: NOW, includeRoster: true })).toBeNull();
  });
});

describe("studio-restricted roles see only their studio (row-level security, nothing faked)", () => {
  it("a manager assigned to studio A gets only studio A classes, summaries and class pages", async () => {
    const asManager = <T,>(fn: Parameters<typeof withActor<T>>[2]) => withActor(db, staff(A.users.manager), fn);
    const list = await asManager((tx) => classList(tx, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7 }));
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.items.every((c) => c.locationId === A.locId)).toBe(true);
    expect(list.items.some((c) => c.classId === upFullB)).toBe(false);

    const summaries = await asManager((tx) => studioSummaries(tx, { organizationId: A.orgId, ...range() }));
    expect(summaries.map((s) => s.locationId)).toEqual([A.locId]);

    const trend = await asManager((tx) => weeklyTrend(tx, { organizationId: A.orgId, ...range() }));
    expect(trend.length).toBeGreaterThan(0);

    expect(await asManager((tx) => classInvestigation(tx, { organizationId: A.orgId, classId: upFullB, now: NOW, includeRoster: true }))).toBeNull();
    expect(await asManager((tx) => classInvestigation(tx, { organizationId: A.orgId, classId: upQuiet, now: NOW, includeRoster: true }))).not.toBeNull();

    const options = await asManager((tx) => loadFilterOptions(tx, A.orgId));
    expect(options.studios.map((s) => s.id)).toEqual([A.locId]);
  });

  it("an owner sees both studios and an owner of another org sees nothing of this tenant", async () => {
    const asOwner = await withActor(db, staff(A.users.owner), (tx) => classList(tx, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7 }));
    expect(new Set(asOwner.items.map((c) => c.locationId))).toEqual(new Set([A.locId, A.locId2]));
    const crossTenant = await withActor(db, staff(B.users.owner), async (tx) => ({
      list: await classList(tx, { organizationId: A.orgId, now: NOW, direction: "upcoming", days: 7 }),
      summaries: await studioSummaries(tx, { organizationId: A.orgId, ...range() }),
      one: await classInvestigation(tx, { organizationId: A.orgId, classId: pastA1, now: NOW, includeRoster: true }),
    }));
    expect(crossTenant.list.items).toEqual([]);
    expect(crossTenant.summaries).toEqual([]);
    expect(crossTenant.one).toBeNull();
  });
});

describe("studio campaign effectiveness", () => {
  it("lists run campaigns that target the studio, with the attribution module's reliability wording, and nothing else", async () => {
    const C = await makeOrg(db);
    const ins = async (orgId: string, name: string, status: string, locs: string[]) =>
      (await db.query<{ id: string }>(
        "insert into campaigns (organization_id, name, objective, status, location_ids) values ($1,$2,'quiet_class',$3,$4::uuid[]) returning id", [orgId, name, status, locs])).rows[0].id;
    const targeted = await ins(C.orgId, "Studio A quiet classes", "completed", [C.locId]);
    await ins(C.orgId, "Draft for A", "draft", [C.locId]); // never run
    await ins(C.orgId, "Studio B only", "completed", [C.locId2]); // different studio
    await ins(C.orgId, "Untargeted", "completed", []); // no studio targeting: not attributed to a studio
    const other = await makeOrg(db);
    await ins(other.orgId, "Other tenant", "completed", [C.locId]); // even if it names this studio id

    const list = await studioCampaigns(db, { organizationId: C.orgId, locationId: C.locId });
    expect(list.map((c) => c.name)).toEqual(["Studio A quiet classes"]);
    expect(list[0].id).toBe(targeted);
    expect(list[0].results?.bookingLift.reliability).toBe("no_holdout"); // no randomised holdout recorded
    expect(list[0].results?.caveat).toMatch(/Do not treat these figures as proven incremental revenue/);
    expect(await studioCampaigns(db, { organizationId: C.orgId, locationId: C.locId2 }).then((r) => r.map((c) => c.name))).toEqual(["Studio B only"]);
    // Pages run these under row-level security: managers and analysts must be able to read every table involved.
    for (const user of [C.users.manager, C.users.analyst, C.users.owner]) {
      const rls = await withActor(db, staff(user), (tx) => studioCampaigns(tx, { organizationId: C.orgId, locationId: C.locId }));
      expect(rls.map((c) => c.name)).toEqual(["Studio A quiet classes"]);
      expect(rls[0].results).not.toBeNull();
    }
  });
});

describe("filter options", () => {
  it("lists this organization's studios, instructors and class types only", async () => {
    const o = await loadFilterOptions(db, A.orgId);
    expect(o.studios.map((s) => s.name)).toEqual(["Studio a", "Studio b"]);
    expect(o.instructors.map((i) => i.name)).toEqual(["Alex R.", "Jordan T."]);
    expect(o.classTypes.map((t) => t.name).sort()).toEqual(["Reformer Burn", "Signature Reformer"]);
    const b = await loadFilterOptions(db, B.orgId);
    expect(b.instructors).toEqual([]);
  });
});

describe("dashboard pages render real data under each role", () => {
  type Role = "owner" | "studio_manager" | "analyst";
  const as = (role: Role) => {
    const userId = role === "owner" ? A.users.owner : role === "studio_manager" ? A.users.manager : A.users.analyst;
    pageState.ctx = makeStaffContext(db, { orgId: A.orgId, userId, role, locationIds: role === "studio_manager" ? [A.locId] : [], now: NOW });
  };
  const sp = (o: Record<string, string> = {}) => Promise.resolve(o);

  it("studios index: owner sees every studio card, a studio manager only their own", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/studios/page");
    as("owner");
    const owner = html(await Page({ searchParams: sp() }));
    expect(owner).toContain("Studio a");
    expect(owner).toContain("Studio b");
    expect(owner).toContain(`/dashboard/studios/${A.locId2}?range=28`);
    expect(owner).toContain("Reserved occupancy");
    as("studio_manager");
    const manager = html(await Page({ searchParams: sp() }));
    expect(manager).toContain("Studio a");
    expect(manager).not.toContain("Studio b");
    // A forged studio filter for a studio they cannot see is ignored, not honoured.
    const forged = html(await Page({ searchParams: sp({ studio: A.locId2 }) }));
    expect(forged).not.toContain("Studio b");
  });

  it("studio page: shows every section, honours filters, and is not found for another studio or garbage ids", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/studios/[id]/page");
    as("owner");
    const page = html(await Page({ params: Promise.resolve({ id: A.locId }), searchParams: sp({ range: "90" }) }));
    for (const text of ["Weekly occupancy trend", "Reserved occupancy by weekday and hour", "By hour of day", "By day of week", "Instructor performance",
      "Class type performance", "Booking lead time", "Upcoming quiet classes", "Campaign effectiveness", "Attendance vs reservation", "Alex R.", "Reformer Burn"]) {
      expect(page).toContain(text);
    }
    expect(page).toContain("Draft campaign"); // owners hold campaigns.manage
    const filtered = html(await Page({ params: Promise.resolve({ id: A.locId }), searchParams: sp({ instructor: instrB, classType: typeB }) }));
    expect(filtered).toContain("Jordan T.");
    const none = html(await Page({ params: Promise.resolve({ id: A.locId }), searchParams: sp({ instructor: randomUUID() }) }));
    expect(none).toContain("Reserved occupancy"); // an unknown instructor id is ignored rather than trusted
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: "not-a-uuid" }), searchParams: sp() }))).toContain("404");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: randomUUID() }), searchParams: sp() }))).toContain("404");
    as("studio_manager");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: A.locId2 }), searchParams: sp() }))).toContain("404");
    expect(html(await Page({ params: Promise.resolve({ id: A.locId }), searchParams: sp() }))).toContain("Weekly occupancy trend");
    as("analyst");
    expect(html(await Page({ params: Promise.resolve({ id: A.locId }), searchParams: sp() }))).not.toContain("Draft campaign");
  });

  it("classes list: badges, past toggle, filters, and studio scoping", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/classes/page");
    as("owner");
    const up = html(await Page({ searchParams: sp() }));
    expect(up).toContain("Quiet");
    expect(up).toContain("Nearly full");
    expect(up).toContain("Full");
    expect(up).toContain(`/dashboard/classes/${upQuiet}`);
    expect(up).toContain("Past classes");
    const past = html(await Page({ searchParams: sp({ when: "past", days: "14" }) }));
    expect(past).toContain(`/dashboard/classes/${pastA1}`);
    expect(past).not.toContain(`/dashboard/classes/${upQuiet}`);
    expect(past).not.toContain(`/dashboard/classes/${canceledClass}`);
    expect(html(await Page({ searchParams: sp({ when: "past", days: "14", canceled: "1" }) }))).toContain(`/dashboard/classes/${canceledClass}`);
    expect(html(await Page({ searchParams: sp({ instructor: instrB }) }))).not.toContain(`/dashboard/classes/${upQuiet}`);
    expect(html(await Page({ searchParams: sp({ days: "9999", when: "bogus" }) }))).toContain("Next 7 days");
    as("studio_manager");
    const mgr = html(await Page({ searchParams: sp() }));
    expect(mgr).toContain(`/dashboard/classes/${upQuiet}`);
    expect(mgr).not.toContain(`/dashboard/classes/${upFullB}`);
    expect(mgr).not.toContain("Studio b");
  });

  it("class page: investigation sections, roster only for member viewers, campaign link only for campaign managers", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/classes/[id]/page");
    as("owner");
    const quiet = html(await Page({ params: Promise.resolve({ id: upQuiet }) }));
    expect(quiet).toContain("Draft a quiet-class campaign");
    expect(quiet).toContain(`/dashboard/campaigns/new?classId=${upQuiet}`);
    for (const text of ["Bookable spots", "Reservations", "Compared with the same slot", "Roster", "Quiet"]) expect(quiet).toContain(text);
    const held = html(await Page({ params: Promise.resolve({ id: pastA1 }) }));
    expect(held).toContain("Roster0"); // member names for roles with members.view
    expect(held).toContain("When reservations were canceled");
    expect(held).not.toContain("Draft a quiet-class campaign"); // past class: nothing to promote
    as("analyst");
    const analyst = html(await Page({ params: Promise.resolve({ id: pastA1 }) }));
    expect(analyst).toContain("Member names are only shown to roles with member access");
    expect(analyst).not.toContain("Roster0");
    expect(html(await Page({ params: Promise.resolve({ id: upQuiet }) }))).not.toContain("Draft a quiet-class campaign");
    as("studio_manager");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: upFullB }) }))).toContain("404");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: "nope" }) }))).toContain("404");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: bClassOfOtherOrg }) }))).toContain("404");
  });
});
