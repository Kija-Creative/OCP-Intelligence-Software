import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { enrolled, makeClass, makeMember, makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { listEnrollmentCandidates, simulateAttendance, simulateBooking, simulateClassHeld } from "@/modules/demo/tools";
import { processPendingAttendance } from "@/modules/loyalty/service";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

describe("demonstration tools are confined to demonstration organizations", () => {
  it("refuse to run for a real (non-demo) organization", async () => {
    const org = await makeOrg(db);
    await db.query("update organizations set is_demo = false where id = $1", [org.orgId]);
    const m = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, m);
    await expect(simulateAttendance(db, { organizationId: org.orgId, memberId: m, count: 3 })).rejects.toThrow(/demonstration/);
    await expect(listEnrollmentCandidates(db, org.orgId)).rejects.toThrow(/demonstration/);
    expect((await one<{ n: number }>("select count(*)::int n from classes where organization_id = $1 and source = 'demo'", [org.orgId])).n).toBe(0);
  });
});

describe("simulated studio events flow through the REAL loyalty engine", () => {
  it("simulated attendance produces stamps and a reward via the normal batch path", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, m, NOW); // enrolled "just now": nothing to credit yet
    expect(await simulateAttendance(db, { organizationId: org.orgId, memberId: m, count: 5, now: NOW })).toEqual({ created: 5 });
    expect(await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).toMatchObject({ awarded: 5, rewardsIssued: 1 });
    expect((await one<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id=$1", [m])).n).toBe(5);
    expect(await one("select source from attendance_events where member_id=$1 limit 1", [m])).toEqual({ source: "demo" });
  });

  it("requires enrolment and bounds the count", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId);
    await expect(simulateAttendance(db, { organizationId: org.orgId, memberId: m, count: 3, now: NOW })).rejects.toThrow(/not enrolled/);
    await enrolled(db, org.orgId, m, NOW);
    expect((await simulateAttendance(db, { organizationId: org.orgId, memberId: m, count: 999, now: NOW })).created).toBe(15);
  });

  it("booking an upcoming class then holding it yields a verified check-in that earns a stamp", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, m, addHours(NOW, -48));
    const cls = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20) });
    await simulateBooking(db, { organizationId: org.orgId, memberId: m, classId: cls, now: NOW });
    await expect(simulateBooking(db, { organizationId: org.orgId, memberId: m, classId: await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -5) }), now: NOW })).rejects.toThrow(/not bookable/);
    await simulateClassHeld(db, { organizationId: org.orgId, memberId: m, classId: cls, now: NOW });
    expect(await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).toMatchObject({ awarded: 1 });
  });

  it("lists only members who are not enrolled", async () => {
    const org = await makeOrg(db);
    const a = await makeMember(db, org.orgId);
    const b = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, a);
    const c = await listEnrollmentCandidates(db, org.orgId, 10);
    expect(c.map((x) => x.id)).toEqual([b]);
    expect(c[0].phoneLast4).toBe("0100");
  });
});
