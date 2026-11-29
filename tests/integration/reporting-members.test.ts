import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { html, makeStaffContext, thrownDigest } from "./reporting-page-harness";
import { hasPermission, PermissionError, type Permission } from "@/lib/auth/permissions";
import type { StaffContext } from "@/lib/context";
import type { StaffSession } from "@/lib/auth/session";
import { resetRateLimits } from "@/lib/security/rate-limit";
import { attend, attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { addDays, addHours } from "@/lib/time";
import { DEFAULT_RETENTION_CONFIG } from "@/config/defaults";
import { processAttendanceEvent } from "@/modules/loyalty/service";
import {
  adjustMemberStamps, adjustmentInput, describeAdminError, describeRiskFormula, escapeLike, exclusionInput, firstIssue, listMembers,
  loadMemberProfile, loadRetentionSettings, MemberAdminError, normalizeSearch, parseFactors, parseMemberQuery, reversalInput,
  reverseMemberLedgerEntry, riskDistribution, riskHistory, riskList, runRiskEvaluation, setMemberExclusion,
  type MemberQuery,
} from "@/modules/reporting/members";
import { LoyaltyError } from "@/modules/loyalty/service";

// Page and action tests: the real pages and server actions run against the test database; only request plumbing is replaced.
const hoisted = vi.hoisted(() => ({ ctx: null as unknown, db: null as unknown, session: null as unknown }));
vi.mock("@/lib/context", async (orig) => ({
  ...(await orig<typeof import("@/lib/context")>()),
  staffContext: async (permission?: Permission) => {
    const c = hoisted.ctx as StaffContext;
    if (permission && !hasPermission(c.session.role, permission)) throw new Error("FORBIDDEN");
    return c;
  },
}));
vi.mock("@/lib/auth/session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/session")>()),
  assertStaff: async (permission: Permission) => {
    const s = hoisted.session as StaffSession | null;
    if (!s || !hasPermission(s.role, permission)) throw new PermissionError(permission);
    return s;
  },
}));
vi.mock("@/lib/database", () => ({ getDb: async () => hoisted.db }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

let db: Database;
let A: TestOrg;
let B: TestOrg;
let ava: string, bob: string, under: string, enrolledMember: string, otherOrgMember: string;
const staff = (userId: string): Actor => ({ kind: "staff", userId });
const q = (over: Partial<MemberQuery> = {}): MemberQuery => ({ sort: "name", page: 1, ...over });
const names = (rows: { firstName: string }[]) => rows.map((r) => r.firstName);

const snapshot = (orgId: string, memberId: string, asOf: string, score: number, classification: string, factors: unknown[] = []) =>
  db.query(
    `insert into member_risk_snapshots (organization_id, member_id, as_of, score, classification, factors, days_since_last_attendance)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7)`, [orgId, memberId, asOf, score, classification, JSON.stringify(factors), 12]);
const membership = (orgId: string, memberId: string, type: string, status: string, asOf = NOW) =>
  db.query(
    `insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, plan_name, status, as_of)
     values ($1,$2,'test',$3,$4,$5,$6,$7)`, [orgId, memberId, randomUUID(), type, `${type} plan`, status, asOf.toISOString()]);
const audits = async (orgId: string, action: string) =>
  (await db.query<{ entity_id: string; actor_user_id: string; metadata: Record<string, unknown> }>(
    "select entity_id, actor_user_id, metadata from audit_logs where organization_id = $1 and action = $2 order by created_at", [orgId, action])).rows;

const factor = (key: string, points: number) => ({ key, label: `Factor ${key}`, subscore: 0.5, weight: 0.3, points, detail: `detail for ${key}` });

beforeAll(async () => {
  db = await createTestDb();
  hoisted.db = db;
  A = await makeOrg(db);
  B = await makeOrg(db);
  ava = await makeMember(db, A.orgId, { first: "Ava", email: "ava.chen@example.test", locId: A.locId });
  bob = await makeMember(db, A.orgId, { first: "Bob", email: "bob@example.test", locId: A.locId2 });
  await makeMember(db, A.orgId, { first: "Cara", email: null, locId: A.locId });
  await makeMember(db, A.orgId, { first: "Pat%", email: "pat.percent@example.test" });
  under = await makeMember(db, A.orgId, { first: "Pat_x", email: "pat.under@example.test" });
  await makeMember(db, A.orgId, { first: "Patrick", email: "patrick@example.test" });
  await makeMember(db, A.orgId, { first: "Back\\slash", email: "slash@example.test" });
  enrolledMember = await makeMember(db, A.orgId, { first: "Enrolled", locId: A.locId });
  otherOrgMember = await makeMember(db, B.orgId, { first: "Ava", email: "ava.chen@example.test" });
  await db.query("update members set last_name = $2 where id = $1", [ava, "Chen"]);
  await db.query("update members set last_name = $2 where id = $1", [bob, "Brooks"]);

  await snapshot(A.orgId, ava, "2026-03-01", 20, "healthy");
  await snapshot(A.orgId, ava, "2026-03-10", 72, "at_risk", [factor("recency", 30), factor("cadence_decline", 20)]); // latest wins
  await snapshot(A.orgId, bob, "2026-03-10", 40, "declining", [factor("recency", 25)]);
  await snapshot(A.orgId, under, "2026-03-10", 10, "healthy");
  await snapshot(B.orgId, otherOrgMember, "2026-03-10", 99, "at_risk");

  await membership(A.orgId, ava, "unlimited", "active", addHours(NOW, -100));
  await membership(A.orgId, ava, "class_pack", "expired", addHours(NOW, -10)); // newer but expired: the active plan is "current"
  await membership(A.orgId, bob, "class_pack", "active");
  await membership(B.orgId, otherOrgMember, "unlimited", "active");

  await enrolled(db, A.orgId, ava);
  await enrolled(db, A.orgId, enrolledMember);
  for (const id of await attendMany(db, { orgId: A.orgId, memberId: enrolledMember, locId: A.locId, count: 3 }))
    await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: A.orgId, attendanceEventId: id, now: NOW }));
});
afterAll(async () => db.close());

describe("search helpers", () => {
  it("escapes LIKE wildcards and the escape character itself", () => {
    expect(escapeLike("100%")).toBe("100\\%");
    expect(escapeLike("a_b")).toBe("a\\_b");
    expect(escapeLike("back\\slash")).toBe("back\\\\slash");
    expect(escapeLike("plain")).toBe("plain");
  });
  it("normalises whitespace and length, and treats blank input as no search", () => {
    expect(normalizeSearch("  ava   chen ")).toBe("ava chen");
    expect(normalizeSearch("   ")).toBeUndefined();
    expect(normalizeSearch(undefined)).toBeUndefined();
    expect(normalizeSearch("x".repeat(500))).toHaveLength(100);
  });
  it("parseMemberQuery drops anything that is not in the allow-lists", () => {
    const studio = randomUUID();
    const ok = parseMemberQuery({ q: " ava ", risk: "at_risk", membership: "unlimited", loyalty: "yes", studio, sort: "risk", page: "3", outreach: "excluded" }, [studio]);
    expect(ok).toEqual({ search: "ava", riskClass: "at_risk", membershipType: "unlimited", loyalty: "yes", excluded: true, locationId: studio, sort: "risk", page: 3 });
    const bad = parseMemberQuery({ risk: "'; drop table members", membership: "gold", loyalty: "maybe", studio: randomUUID(), sort: "name; --", page: "-4", outreach: "x" }, [studio]);
    expect(bad).toEqual({ search: undefined, riskClass: undefined, membershipType: undefined, loyalty: undefined, excluded: undefined, locationId: undefined, sort: "name", page: 1 });
    expect(parseMemberQuery({ page: "abc" }, []).page).toBe(1);
    expect(parseMemberQuery({ page: "99999999" }, []).page).toBe(100_000);
    expect(parseMemberQuery({ risk: "unscored", studio: "not-a-uuid" }, [studio])).toMatchObject({ riskClass: "unscored", locationId: undefined });
  });
});

describe("member directory", () => {
  it("searches name and email by case-insensitive substring", async () => {
    expect(names((await listMembers(db, A.orgId, q({ search: "ava" }))).rows)).toEqual(["Ava"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "AVA CHEN" }))).rows)).toEqual(["Ava"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "bob@example" }))).rows)).toEqual(["Bob"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "Pat" }))).rows).sort()).toEqual(["Pat%", "Pat_x", "Patrick"]);
  });

  it("matches wildcard characters literally (escaped), never as patterns", async () => {
    expect(names((await listMembers(db, A.orgId, q({ search: "Pat%" }))).rows)).toEqual(["Pat%"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "Pat_" }))).rows)).toEqual(["Pat_x"]); // not "Patrick"
    expect(names((await listMembers(db, A.orgId, q({ search: "%" }))).rows)).toEqual(["Pat%"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "_" }))).rows)).toEqual(["Pat_x"]);
    expect(names((await listMembers(db, A.orgId, q({ search: "\\" }))).rows)).toEqual(["Back\\slash"]);
  });

  it("treats injection attempts as plain text and leaves the table intact", async () => {
    for (const s of ["'; drop table members; --", "x' or '1'='1", "\") or true --"]) {
      expect((await listMembers(db, A.orgId, q({ search: s }))).total).toBe(0);
    }
    expect((await db.query<{ n: number }>("select count(*)::int n from members where organization_id = $1", [A.orgId])).rows[0].n).toBe(8);
  });

  it("uses the active membership as current, the latest risk snapshot, loyalty and last attended", async () => {
    const r = (await listMembers(db, A.orgId, q({ search: "ava" }))).rows[0];
    expect(r).toMatchObject({ membershipType: "unlimited", membershipStatus: "active", riskClass: "at_risk", riskScore: 72, loyaltyEnrolled: true, lifetimeStamps: 0, excluded: false, studioName: "Studio a" });
    const e = (await listMembers(db, A.orgId, q({ search: "Enrolled" }))).rows[0];
    expect(e.lifetimeStamps).toBe(3);
    expect(e.lastAttendedAt).toBeInstanceOf(Date);
    const never = (await listMembers(db, A.orgId, q({ search: "Cara" }))).rows[0];
    expect(never).toMatchObject({ riskClass: null, membershipType: null, loyaltyEnrolled: false, lastAttendedAt: null, lifetimeStamps: null });
  });

  it("filters by risk class (including unscored), membership type, loyalty and studio", async () => {
    expect(names((await listMembers(db, A.orgId, q({ riskClass: "at_risk" }))).rows)).toEqual(["Ava"]);
    expect(names((await listMembers(db, A.orgId, q({ riskClass: "declining" }))).rows)).toEqual(["Bob"]);
    expect((await listMembers(db, A.orgId, q({ riskClass: "unscored" }))).total).toBe(5); // 8 members - ava, bob, under
    expect(names((await listMembers(db, A.orgId, q({ membershipType: "class_pack" }))).rows)).toEqual(["Bob"]);
    expect(names((await listMembers(db, A.orgId, q({ loyalty: "yes" }))).rows).sort()).toEqual(["Ava", "Enrolled"]);
    expect((await listMembers(db, A.orgId, q({ loyalty: "no" }))).total).toBe(6);
    expect(names((await listMembers(db, A.orgId, q({ locationId: A.locId2 }))).rows)).toEqual(["Bob"]);
    expect(names((await listMembers(db, A.orgId, q({ locationId: A.locId, loyalty: "yes" }))).rows).sort()).toEqual(["Ava", "Enrolled"]);
  });

  it("sorts by name, risk score and stamps, and filters excluded members", async () => {
    const byRisk = (await listMembers(db, A.orgId, q({ sort: "risk" }))).rows;
    expect(names(byRisk).slice(0, 3)).toEqual(["Ava", "Bob", "Pat_x"]);
    expect(byRisk.slice(3).every((r) => r.riskScore === null)).toBe(true);
    expect(names((await listMembers(db, A.orgId, q({ sort: "stamps" }))).rows)[0]).toBe("Enrolled");
    const byName = (await listMembers(db, A.orgId, q({ sort: "name" }))).rows.map((r) => r.lastName.toLowerCase());
    expect(byName).toEqual([...byName].sort());
    const flagged = await makeMember(db, A.orgId, { first: "Flagged", excluded: true });
    expect(names((await listMembers(db, A.orgId, q({ excluded: true }))).rows)).toEqual(["Flagged"]);
    await db.query("delete from members where id = $1", [flagged]);
  });

  it("paginates with stable, non-overlapping pages and reports totals", async () => {
    const P = await makeOrg(db);
    for (let i = 0; i < 17; i++) await makeMember(db, P.orgId, { first: `Pg${String(i).padStart(2, "0")}` });
    const p1 = await listMembers(db, P.orgId, q({ page: 1 }), 7);
    const p2 = await listMembers(db, P.orgId, q({ page: 2 }), 7);
    const p3 = await listMembers(db, P.orgId, q({ page: 3 }), 7);
    expect([p1.rows.length, p2.rows.length, p3.rows.length]).toEqual([7, 7, 3]);
    expect([p1.total, p1.pageCount, p3.pageCount]).toEqual([17, 3, 3]);
    const ids = [...p1.rows, ...p2.rows, ...p3.rows].map((r) => r.id);
    expect(new Set(ids).size).toBe(17);
    const beyond = await listMembers(db, P.orgId, q({ page: 9 }), 7);
    expect(beyond.rows).toEqual([]);
    expect(beyond.pageCount).toBe(1);
  });

  it("never returns another tenant's members, even for an identical name and email", async () => {
    const res = await listMembers(db, A.orgId, q({ search: "ava.chen@example.test" }));
    expect(res.rows.map((r) => r.id)).toEqual([ava]);
    expect((await listMembers(db, B.orgId, q({ riskClass: "declining" }))).total).toBe(0);
    expect((await listMembers(db, B.orgId, q({}))).rows.map((r) => r.id)).toEqual([otherOrgMember]);
  });

  it("front desk can list members but row-level security hides risk and membership data from them", async () => {
    const res = await withActor(db, staff(A.users.frontDeskA), (tx) => listMembers(tx, A.orgId, q({ search: "ava" })));
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ riskClass: null, riskScore: null, membershipType: null });
    const asManager = await withActor(db, staff(A.users.manager), (tx) => listMembers(tx, A.orgId, q({ search: "ava" })));
    expect(asManager.rows[0]).toMatchObject({ riskClass: "at_risk", membershipType: "unlimited" });
  });
});

describe("member profile", () => {
  it("assembles risk factors, loyalty card, ledger, attendance, upcoming bookings and consent", async () => {
    const m = await makeMember(db, A.orgId, { first: "Profile" });
    await enrolled(db, A.orgId, m);
    const ids = await attendMany(db, { orgId: A.orgId, memberId: m, locId: A.locId, count: 5 });
    for (const id of ids) await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: A.orgId, attendanceEventId: id, now: NOW }));
    await snapshot(A.orgId, m, "2026-03-10", 66, "at_risk", [factor("recency", 40), factor("cancellations", 10)]);
    await db.query(
      "insert into communication_preferences (organization_id, member_id, channel, category, status, source) values ($1,$2,'email','promotional','opted_in','signup'), ($1,$2,'sms','promotional','unknown',null)", [A.orgId, m]);
    const future = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, 30) });
    await book(db, { orgId: A.orgId, classId: future, memberId: m, locId: A.locId });
    const canceled = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, 50) });
    await book(db, { orgId: A.orgId, classId: canceled, memberId: m, locId: A.locId, status: "canceled" }); // canceled bookings are not "upcoming"

    const p = (await loadMemberProfile(db, { organizationId: A.orgId, memberId: m, now: NOW }))!;
    expect(p.member).toMatchObject({ firstName: "Profile", excluded: false });
    expect(p.risk).toMatchObject({ score: 66, classification: "at_risk", asOf: "2026-03-10" });
    expect(p.risk?.factors.map((f) => f.key)).toEqual(["recency", "cancellations"]);
    expect(p.card).toMatchObject({ lifetimeStamps: 5 });
    expect(p.card?.availableRewards.length).toBe(1); // the 5-stamp reward
    expect(p.account?.lifetimeStamps).toBe(5);
    expect(p.ledger).toHaveLength(5);
    expect(p.ledger.every((l) => l.reversible && !l.reversed)).toBe(true);
    expect(p.attendance).toHaveLength(5);
    expect(p.attendance[0].occurredAt.getTime()).toBeGreaterThanOrEqual(p.attendance[4].occurredAt.getTime());
    expect(p.upcoming).toHaveLength(1);
    expect(p.consents.map((c) => `${c.channel}:${c.category}:${c.status}`)).toEqual(["email:promotional:opted_in", "sms:promotional:unknown"]);
  });

  it("limits recent attendance to 20 rows and returns null for unknown or other-tenant members", async () => {
    const m = await makeMember(db, A.orgId, { first: "Busy" });
    await attendMany(db, { orgId: A.orgId, memberId: m, locId: A.locId, count: 23, startHoursAgo: 120 });
    const p = (await loadMemberProfile(db, { organizationId: A.orgId, memberId: m, now: NOW }))!;
    expect(p.attendance).toHaveLength(20);
    expect(p.card).toBeNull();
    expect(p.account).toBeNull();
    expect(await loadMemberProfile(db, { organizationId: A.orgId, memberId: randomUUID(), now: NOW })).toBeNull();
    expect(await loadMemberProfile(db, { organizationId: A.orgId, memberId: otherOrgMember, now: NOW })).toBeNull();
    expect(await loadMemberProfile(db, { organizationId: B.orgId, memberId: ava, now: NOW })).toBeNull();
  });

  it("parses stored risk factors defensively", () => {
    expect(parseFactors([factor("recency", 3)])).toHaveLength(1);
    expect(parseFactors("garbage")).toEqual([]);
    expect(parseFactors([{ key: "x" }])).toEqual([]);
    expect(parseFactors(null)).toEqual([]);
  });
});

describe("profile and retention queries run under row-level security for every staff role", () => {
  it("a manager gets the full profile; front desk gets the member without risk, membership or consent data (and nothing throws)", async () => {
    const asManager = await withActor(db, staff(A.users.manager), (tx) => loadMemberProfile(tx, { organizationId: A.orgId, memberId: ava, now: NOW }));
    expect(asManager?.risk?.classification).toBe("at_risk");
    expect(asManager?.membership?.type).toBe("unlimited");
    expect(asManager?.card).not.toBeNull();
    const asFrontDesk = await withActor(db, staff(A.users.frontDeskA), (tx) => loadMemberProfile(tx, { organizationId: A.orgId, memberId: ava, now: NOW }));
    expect(asFrontDesk?.member.firstName).toBe("Ava");
    expect(asFrontDesk?.risk).toBeNull();
    expect(asFrontDesk?.membership).toBeNull();
    expect(asFrontDesk?.consents).toEqual([]);
    expect(asFrontDesk?.card).not.toBeNull(); // loyalty is what front desk needs
  });

  it("an analyst can read retention aggregates; another tenant's owner gets nothing for this member", async () => {
    const dist = await withActor(db, staff(A.users.analyst), async (tx) => ({
      d: await riskDistribution(tx, A.orgId), h: await riskHistory(tx, A.orgId), s: await loadRetentionSettings(tx, A.orgId),
      l: await riskList(tx, { organizationId: A.orgId, now: NOW, classes: ["at_risk"], lookbackDays: 56, includeNames: false, page: 1 }),
    }));
    expect(dist.d.counts.at_risk).toBeGreaterThanOrEqual(1);
    expect(dist.h.length).toBeGreaterThan(0);
    expect(dist.s.cfg.version).toBe(DEFAULT_RETENTION_CONFIG.version);
    expect(dist.l.rows[0].firstName).toBeNull();
    const cross = await withActor(db, staff(B.users.owner), (tx) => loadMemberProfile(tx, { organizationId: A.orgId, memberId: ava, now: NOW }));
    expect(cross).toBeNull();
  });
});

describe("exclusion toggle", () => {
  it("excludes with a reason, records an audit entry with identifiers only, and clears the reason when re-included", async () => {
    const m = await makeMember(db, A.orgId, { first: "Toggle" });
    const res = await setMemberExclusion(db, { organizationId: A.orgId, memberId: m, excluded: true, reason: "Asked us to stop outreach", staffUserId: A.users.manager });
    expect(res).toEqual({ excluded: true, changed: true });
    expect((await db.query("select excluded, exclusion_reason from members where id = $1", [m])).rows[0]).toEqual({ excluded: true, exclusion_reason: "Asked us to stop outreach" });
    let log = await audits(A.orgId, "member.exclusion_changed");
    let entry = log.find((l) => l.entity_id === m)!;
    expect(entry.actor_user_id).toBe(A.users.manager);
    expect(entry.metadata).toEqual({ excluded: true, was_excluded: false, reason_length: 25 });
    expect(JSON.stringify(entry.metadata)).not.toContain("stop outreach"); // free text never goes into the audit log

    await setMemberExclusion(db, { organizationId: A.orgId, memberId: m, excluded: false, reason: "Member re-subscribed", staffUserId: A.users.owner });
    expect((await db.query("select excluded, exclusion_reason from members where id = $1", [m])).rows[0]).toEqual({ excluded: false, exclusion_reason: null });
    log = await audits(A.orgId, "member.exclusion_changed");
    expect(log.filter((l) => l.entity_id === m)).toHaveLength(2);
    entry = log.filter((l) => l.entity_id === m)[1];
    expect(entry.metadata).toMatchObject({ excluded: false, was_excluded: true });
  });

  it("requires a reason", async () => {
    const m = await makeMember(db, A.orgId);
    await expect(setMemberExclusion(db, { organizationId: A.orgId, memberId: m, excluded: true, reason: "  ", staffUserId: A.users.owner })).rejects.toBeInstanceOf(MemberAdminError);
    expect(exclusionInput.safeParse({ memberId: m, excluded: "true", reason: "ab" }).success).toBe(false);
    expect(exclusionInput.safeParse({ memberId: m, excluded: "yes", reason: "valid reason" }).success).toBe(false);
    expect(exclusionInput.parse({ memberId: m, excluded: "false", reason: " valid reason " })).toEqual({ memberId: m, excluded: false, reason: "valid reason" });
    expect((await db.query("select excluded from members where id = $1", [m])).rows[0]).toEqual({ excluded: false });
  });

  it("is refused by the database for roles without write access, and writes no audit entry", async () => {
    const m = await makeMember(db, A.orgId, { first: "Guarded" });
    for (const user of [A.users.frontDeskA, A.users.analyst]) {
      await expect(setMemberExclusion(db, { organizationId: A.orgId, memberId: m, excluded: true, reason: "not allowed", staffUserId: user })).rejects.toMatchObject({ code: "forbidden" });
    }
    expect((await db.query("select excluded from members where id = $1", [m])).rows[0]).toEqual({ excluded: false });
    expect((await audits(A.orgId, "member.exclusion_changed")).some((l) => l.entity_id === m)).toBe(false);
  });

  it("cannot touch another tenant's member, and writes no audit entry for the attempt", async () => {
    await expect(setMemberExclusion(db, { organizationId: A.orgId, memberId: otherOrgMember, excluded: true, reason: "cross tenant attempt", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "member_not_found" });
    await expect(setMemberExclusion(db, { organizationId: B.orgId, memberId: ava, excluded: true, reason: "cross tenant attempt", staffUserId: A.users.owner }))
      .rejects.toBeInstanceOf(MemberAdminError); // org B passed, but the actor is org A staff: RLS shows nothing
    expect((await db.query("select excluded from members where id = any($1::uuid[])", [[otherOrgMember, ava]])).rows).toEqual([{ excluded: false }, { excluded: false }]);
    expect((await audits(B.orgId, "member.exclusion_changed"))).toEqual([]);
  });
});

describe("stamp adjustment and reversal", () => {
  async function fresh() {
    const m = await makeMember(db, A.orgId, { first: "Ledger" });
    await enrolled(db, A.orgId, m);
    return m;
  }
  const lifetime = async (m: string) => (await db.query<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id = $1", [m])).rows[0].n;

  it("posts an adjustment through the loyalty service: ledger entry, staff adjustment row, balance and audit record", async () => {
    const m = await fresh();
    const res = await adjustMemberStamps(db, { organizationId: A.orgId, memberId: m, stampsDelta: 6, reason: "Goodwill for a studio closure", staffUserId: A.users.manager, now: NOW });
    expect(res).toMatchObject({ lifetime: 6, rewardsIssued: 1 }); // crosses the 5-stamp milestone
    expect(await lifetime(m)).toBe(6);
    const ledger = (await db.query<{ entry_type: string; stamps: number; reason: string; created_by: string }>("select entry_type, stamps, reason, created_by from loyalty_ledger where member_id = $1", [m])).rows;
    expect(ledger).toEqual([{ entry_type: "adjustment", stamps: 6, reason: "Goodwill for a studio closure", created_by: A.users.manager }]);
    expect((await db.query<{ n: number }>("select count(*)::int n from staff_adjustments where member_id = $1 and staff_user_id = $2", [m, A.users.manager])).rows[0].n).toBe(1);
    const log = (await audits(A.orgId, "loyalty.adjustment")).filter((l) => l.entity_id !== undefined);
    expect(log.some((l) => l.actor_user_id === A.users.manager && (l.metadata as { delta: number }).delta === 6)).toBe(true);
  });

  it("reverses an entry once (balance restored, unearned reward voided) and refuses a second reversal", async () => {
    const m = await fresh();
    await adjustMemberStamps(db, { organizationId: A.orgId, memberId: m, stampsDelta: 5, reason: "Mistaken credit", staffUserId: A.users.manager, now: NOW });
    expect(await lifetime(m)).toBe(5);
    const entry = (await db.query<{ id: string }>("select id from loyalty_ledger where member_id = $1", [m])).rows[0];
    const res = await reverseMemberLedgerEntry(db, { organizationId: A.orgId, memberId: m, entryId: entry.id, reason: "Credit was a mistake", staffUserId: A.users.owner });
    expect(res).toEqual({ lifetime: 0, rewardsVoided: 1 });
    expect(await lifetime(m)).toBe(0);
    expect((await audits(A.orgId, "loyalty.reversal")).some((l) => l.entity_id === entry.id && l.actor_user_id === A.users.owner)).toBe(true);
    const profile = (await loadMemberProfile(db, { organizationId: A.orgId, memberId: m, now: NOW }))!;
    expect(profile.ledger.find((l) => l.id === entry.id)).toMatchObject({ reversed: true, reversible: false });
    expect(profile.ledger.find((l) => l.entryType === "reversal")).toMatchObject({ reversible: false, stamps: -5 });
    await expect(reverseMemberLedgerEntry(db, { organizationId: A.orgId, memberId: m, entryId: entry.id, reason: "again", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "already_reversed" });
    const reversal = profile.ledger.find((l) => l.entryType === "reversal")!;
    await expect(reverseMemberLedgerEntry(db, { organizationId: A.orgId, memberId: m, entryId: reversal.id, reason: "undo the undo", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "cannot_reverse_reversal" });
  });

  it("rejects a negative adjustment that would go below zero and a member who is not enrolled", async () => {
    const m = await fresh();
    await expect(adjustMemberStamps(db, { organizationId: A.orgId, memberId: m, stampsDelta: -3, reason: "Correct a miscount", staffUserId: A.users.manager }))
      .rejects.toBeInstanceOf(LoyaltyError);
    await expect(adjustMemberStamps(db, { organizationId: A.orgId, memberId: m, stampsDelta: 0, reason: "Nothing to do", staffUserId: A.users.manager }))
      .rejects.toMatchObject({ code: "invalid_delta" });
    expect(await lifetime(m)).toBe(0);
    const notEnrolled = await makeMember(db, A.orgId);
    await expect(adjustMemberStamps(db, { organizationId: A.orgId, memberId: notEnrolled, stampsDelta: 1, reason: "Welcome gift", staffUserId: A.users.manager }))
      .rejects.toMatchObject({ code: "not_enrolled" });
  });

  it("cannot adjust or reverse across tenants, or reverse another member's entry", async () => {
    const mine = await fresh();
    const theirs = await makeMember(db, B.orgId);
    await enrolled(db, B.orgId, theirs);
    await adjustMemberStamps(db, { organizationId: B.orgId, memberId: theirs, stampsDelta: 2, reason: "Org B bonus", staffUserId: B.users.owner, now: NOW });
    const theirEntry = (await db.query<{ id: string }>("select id from loyalty_ledger where member_id = $1", [theirs])).rows[0].id;

    await expect(adjustMemberStamps(db, { organizationId: A.orgId, memberId: theirs, stampsDelta: 5, reason: "cross tenant", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "not_enrolled" });
    await expect(adjustMemberStamps(db, { organizationId: B.orgId, memberId: theirs, stampsDelta: 5, reason: "wrong actor org", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "not_enrolled" });
    await expect(reverseMemberLedgerEntry(db, { organizationId: A.orgId, memberId: theirs, entryId: theirEntry, reason: "cross tenant", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "entry_not_found" });
    await expect(reverseMemberLedgerEntry(db, { organizationId: A.orgId, memberId: mine, entryId: theirEntry, reason: "member mismatch", staffUserId: A.users.owner }))
      .rejects.toMatchObject({ code: "entry_not_found" });
    expect((await db.query<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id = $1", [theirs])).rows[0].n).toBe(2);
  });

  it("validates form input (non-zero whole stamps, bounded, reason required) and maps errors to safe messages", () => {
    const id = randomUUID();
    expect(adjustmentInput.parse({ memberId: id, stamps: "3", reason: "Goodwill" })).toEqual({ memberId: id, stamps: 3, reason: "Goodwill" });
    expect(adjustmentInput.parse({ memberId: id, stamps: "-2", reason: "Fix" }).stamps).toBe(-2);
    for (const stamps of ["0", "", "1.5", "abc", "1001", "-1001"]) expect(adjustmentInput.safeParse({ memberId: id, stamps, reason: "Fine reason" }).success).toBe(false);
    expect(adjustmentInput.safeParse({ memberId: id, stamps: "2", reason: "no" }).success).toBe(false);
    expect(adjustmentInput.safeParse({ memberId: "nope", stamps: "2", reason: "Fine reason" }).success).toBe(false);
    expect(reversalInput.safeParse({ memberId: id, entryId: id, reason: "" }).success).toBe(false);
    const bad = adjustmentInput.safeParse({ memberId: id, stamps: "0", reason: "Fine reason" });
    expect(bad.success ? "" : firstIssue(bad.error)).toBe("Enter a non-zero number of stamps.");
    expect(describeAdminError(new LoyaltyError("negative_balance", "internal text"))).toBe("That would take the stamp total below zero.");
    expect(describeAdminError(new MemberAdminError("not_enrolled", "This member is not enrolled in the loyalty program."))).toMatch(/not enrolled/);
    expect(describeAdminError(new Error("relation members violates constraint secret_detail"))).not.toMatch(/secret_detail/);
  });
});

describe("retention views", () => {
  let R: TestOrg;
  let m1: string, m2: string, m3: string, m4: string, typeX: string;
  beforeAll(async () => {
    R = await makeOrg(db);
    typeX = await makeClassType(db, R.orgId, "Jump Board");
    m1 = await makeMember(db, R.orgId, { first: "Hi", locId: R.locId });
    m2 = await makeMember(db, R.orgId, { first: "Mid", locId: R.locId2 });
    m3 = await makeMember(db, R.orgId, { first: "Ok", locId: R.locId });
    m4 = await makeMember(db, R.orgId, { first: "Away", locId: R.locId });
    await snapshot(R.orgId, m1, "2026-03-03", 30, "declining");
    await snapshot(R.orgId, m1, "2026-03-10", 80, "at_risk", [factor("recency", 45), factor("cadence_decline", 25), factor("absolute_inactivity", 10)]);
    await snapshot(R.orgId, m2, "2026-03-10", 45, "declining", [factor("recency", 30)]);
    await snapshot(R.orgId, m3, "2026-03-10", 5, "healthy");
    await snapshot(R.orgId, m4, "2026-03-10", 20, "inactive");
    await snapshot(R.orgId, m4, "2026-03-03", 10, "healthy");
    // m1 attended the Jump Board class type recently; m2 did not.
    const cls = await makeClass(db, R.orgId, R.locId, { startsAt: addDays(NOW, -10), classTypeId: typeX });
    await attend(db, { orgId: R.orgId, classId: cls, memberId: m1, locId: R.locId, occurredAt: addDays(NOW, -10) });
  });
  const listInput = (over: Partial<Parameters<typeof riskList>[1]> = {}) => ({
    organizationId: R.orgId, now: NOW, classes: ["at_risk", "declining", "inactive"] as ("at_risk" | "declining" | "inactive")[], lookbackDays: 56, includeNames: true, page: 1, ...over,
  });

  it("counts each member once by their LATEST snapshot", async () => {
    const d = await riskDistribution(db, R.orgId);
    expect(d.counts).toEqual({ at_risk: 1, declining: 1, healthy: 1, inactive: 1, insufficient_history: 0 });
    expect(d.total).toBe(4);
    expect(d.evaluatedOn).toBe("2026-03-10");
    expect((await riskDistribution(db, randomUUID())).total).toBe(0);
  });

  it("returns classification history by snapshot date, newest first", async () => {
    const h = await riskHistory(db, R.orgId);
    expect(h.map((r) => r.asOf)).toEqual(["2026-03-10", "2026-03-03"]);
    expect(h[0].counts).toMatchObject({ at_risk: 1, declining: 1, healthy: 1, inactive: 1 });
    expect(h[1].counts).toMatchObject({ declining: 1, healthy: 1 });
    expect(h[1].total).toBe(2);
    expect((await riskHistory(db, R.orgId, 1)).map((r) => r.asOf)).toEqual(["2026-03-10"]);
  });

  it("lists at-risk, declining and inactive members by score with their factors; healthy members are left out", async () => {
    const res = await riskList(db, listInput());
    expect(res.total).toBe(3);
    expect(res.rows.map((r) => [r.firstName, r.score])).toEqual([["Hi", 80], ["Mid", 45], ["Away", 20]]);
    expect(res.rows[0].factors.map((f) => f.key)).toEqual(["recency", "cadence_decline", "absolute_inactivity"]);
    expect(res.rows[0].studioName).toBe("Studio a");
  });

  it("filters by classification, studio and class type attended", async () => {
    expect((await riskList(db, listInput({ classes: ["at_risk"] }))).rows.map((r) => r.firstName)).toEqual(["Hi"]);
    expect((await riskList(db, listInput({ locationId: R.locId2 }))).rows.map((r) => r.firstName)).toEqual(["Mid"]);
    expect((await riskList(db, listInput({ classTypeId: typeX }))).rows.map((r) => r.firstName)).toEqual(["Hi"]);
    expect((await riskList(db, listInput({ classTypeId: typeX, lookbackDays: 5 }))).total).toBe(0); // attendance is older than the window
  });

  it("never fetches member identities for viewers without members.view, and paginates", async () => {
    const anon = await riskList(db, listInput({ includeNames: false }));
    expect(anon.rows.every((r) => r.firstName === null && r.lastName === null)).toBe(true);
    expect(anon.rows[0].memberId).toBe(m1);
    const page2 = await riskList(db, listInput({ pageSize: 2, page: 2 }));
    expect(page2.rows.map((r) => r.firstName)).toEqual(["Away"]);
    expect(page2.total).toBe(3);
  });

  it("is isolated per organization and per role (analysts read snapshots, front desk cannot)", async () => {
    expect((await riskList(db, listInput({ organizationId: A.orgId }))).rows.some((r) => [m1, m2, m3, m4].includes(r.memberId))).toBe(false);
    const asAnalyst = await withActor(db, staff(R.users.analyst), (tx) => riskDistribution(tx, R.orgId));
    expect(asAnalyst.total).toBe(4);
    const asFrontDesk = await withActor(db, staff(R.users.frontDeskA), (tx) => riskDistribution(tx, R.orgId));
    expect(asFrontDesk.total).toBe(0);
    const otherOwner = await withActor(db, staff(B.users.owner), (tx) => riskDistribution(tx, R.orgId));
    expect(otherOwner.total).toBe(0);
  });

  it("reads thresholds and weights from organization settings and renders the formula with them", async () => {
    const def = await loadRetentionSettings(db, R.orgId);
    expect(def.cfg.weights).toEqual(DEFAULT_RETENTION_CONFIG.weights);
    await db.query("update organization_settings set retention_config = $2::jsonb where organization_id = $1",
      [R.orgId, JSON.stringify({ weights: { recency: 0.7, cadenceDecline: 0.1, absoluteInactivity: 0.1, cancellations: 0.1 }, thresholds: { atRisk: 55, declining: 20, inactiveDays: 45 } })]);
    const custom = await loadRetentionSettings(db, R.orgId);
    expect(custom.cfg.weights.recency).toBe(0.7);
    expect(custom.cfg.thresholds).toEqual({ atRisk: 55, declining: 20, inactiveDays: 45 });
    expect(custom.cfg.recentWindowDays).toBe(DEFAULT_RETENTION_CONFIG.recentWindowDays); // unspecified keys keep defaults
    expect(custom.usingDefaults).toBe(false);
    const text = describeRiskFormula(custom.cfg).join(" ");
    expect(text).toContain("0.7 × recency");
    expect(text).toContain("45 or more days");
    expect(text).toContain("score of 55 or more");
    expect(describeRiskFormula(DEFAULT_RETENTION_CONFIG).join(" ")).toContain(`minus ${DEFAULT_RETENTION_CONFIG.upcomingBookingCredit} points`);
  });

  it("reports defaults when the organization has no overrides", async () => {
    const clean = await makeOrg(db);
    await db.query("update organization_settings set retention_config = '{}'::jsonb where organization_id = $1", [clean.orgId]);
    expect((await loadRetentionSettings(db, clean.orgId)).usingDefaults).toBe(true);
  });
});

describe("run risk evaluation", () => {
  it("scores the organization's members, audits who ran it with counts only, and never touches other tenants", async () => {
    const E = await makeOrg(db);
    const other = await makeOrg(db);
    const active = await makeMember(db, E.orgId);
    await attendMany(db, { orgId: E.orgId, memberId: active, locId: E.locId, count: 3 });
    await makeMember(db, E.orgId); // never attended: insufficient history
    await makeMember(db, other.orgId);
    const res = await runRiskEvaluation(db, { organizationId: E.orgId, staffUserId: E.users.owner, now: NOW });
    expect(res.evaluated).toBe(2);
    expect(Object.values(res.byClass).reduce((s, n) => s + n, 0)).toBe(2);
    expect((await db.query<{ n: number }>("select count(*)::int n from member_risk_snapshots where organization_id = $1", [E.orgId])).rows[0].n).toBe(2);
    expect((await db.query<{ n: number }>("select count(*)::int n from member_risk_snapshots where organization_id = $1", [other.orgId])).rows[0].n).toBe(0);
    const log = await audits(E.orgId, "retention.risk_evaluation_run");
    expect(log).toHaveLength(1);
    expect(log[0].actor_user_id).toBe(E.users.owner);
    expect(log[0].metadata).toMatchObject({ evaluated: 2, as_of: res.asOf });
    expect(Object.keys(log[0].metadata).sort()).toEqual(["as_of", "at_risk", "declining", "evaluated", "healthy", "inactive", "insufficient_history"]);
    // Running again the same day overwrites rather than duplicating snapshots.
    await runRiskEvaluation(db, { organizationId: E.orgId, staffUserId: E.users.owner, now: NOW });
    expect((await db.query<{ n: number }>("select count(*)::int n from member_risk_snapshots where organization_id = $1", [E.orgId])).rows[0].n).toBe(2);
    expect(await audits(E.orgId, "retention.risk_evaluation_run")).toHaveLength(2);
  });
});

type Role = "owner" | "studio_manager" | "front_desk" | "analyst";
const userFor = (role: Role) => ({ owner: A.users.owner, studio_manager: A.users.manager, front_desk: A.users.frontDeskA, analyst: A.users.analyst })[role];
/** Signs the test in as `role` for pages (staffContext) and server actions (assertStaff). */
function signIn(role: Role | null) {
  if (!role) { hoisted.session = null; return; }
  const locationIds = role === "studio_manager" || role === "front_desk" ? [A.locId] : [];
  hoisted.ctx = makeStaffContext(db, { orgId: A.orgId, userId: userFor(role), role, locationIds, now: NOW });
  hoisted.session = (hoisted.ctx as StaffContext).session;
}
const sp = (o: Record<string, string> = {}) => Promise.resolve(o);
const form = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe("pager", () => {
  it("keeps filters in previous/next links, omits page=1 and disables the ends", async () => {
    const { Pager } = await import("@/components/members/pager");
    const { createElement } = await import("react");
    const mid = html(createElement(Pager, { basePath: "/dashboard/members", params: { q: "ava chen", risk: "at_risk", sort: undefined }, page: 2, pageCount: 3, total: 120, pageSize: 50 }));
    expect(mid).toContain('href="/dashboard/members?q=ava+chen&amp;risk=at_risk"'); // previous -> page 1 has no page param
    expect(mid).toContain('href="/dashboard/members?q=ava+chen&amp;risk=at_risk&amp;page=3"');
    expect(mid).toContain("Showing 51-100 of 120");
    expect(mid).not.toContain("sort=");
    const first = html(createElement(Pager, { basePath: "/dashboard/members", params: {}, page: 1, pageCount: 1, total: 0, pageSize: 50 }));
    expect(first).toContain("No results");
    expect(first).not.toContain("<a ");
  });
});

describe("member pages render real data under each role", () => {
  it("directory: search, filters and paging render; front desk gets a limited view; analysts are refused", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/members/page");
    signIn("owner");
    const all = html(await Page({ searchParams: sp() }));
    expect(all).toContain(`/dashboard/members/${ava}`);
    expect(all).toContain("Ava Chen");
    expect(all).toContain("At risk");
    expect(all).toContain("Not enrolled");
    const pat = html(await Page({ searchParams: sp({ q: "Pat%" }) }));
    expect(pat).toContain("Pat%");
    expect(pat).not.toContain("Patrick");
    expect(html(await Page({ searchParams: sp({ q: "zzzz-no-such" }) }))).toContain("No members match these filters");
    expect(html(await Page({ searchParams: sp({ page: "9" }) }))).toContain("No members on this page");
    expect(html(await Page({ searchParams: sp({ risk: "at_risk", sort: "risk" }) }))).toContain("Ava Chen");
    signIn("front_desk");
    const fd = html(await Page({ searchParams: sp() }));
    expect(fd).toContain("Limited view");
    expect(fd).toContain("Ava Chen");
    expect(fd).not.toContain("Explainable heuristic"); // no risk badges: row-level security hides snapshots from front desk
    expect(all).toContain("Explainable heuristic");
    signIn("analyst");
    await expect(Page({ searchParams: sp() })).rejects.toThrow("FORBIDDEN");
  });

  it("profile: risk factors with the disclaimer, loyalty, consent and staff actions, gated per role", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/members/[id]/page");
    signIn("owner");
    const owner = html(await Page({ params: Promise.resolve({ id: ava }) }));
    for (const text of ["Not a validated churn predictor", "Factor recency", "detail for recency", "Loyalty card", "Communication consent", "Recent attendance (last 20)",
      "Upcoming bookings", "Exclude from automated outreach", "Post adjustment", "Stamp ledger"]) expect(owner).toContain(text);
    signIn("front_desk");
    const fd = html(await Page({ params: Promise.resolve({ id: ava }) }));
    expect(fd).toContain("Limited view");
    expect(fd).not.toContain("Post adjustment");
    expect(fd).not.toContain("Factor recency");
    expect(fd).toContain("needs the loyalty adjustment permission");
    signIn("studio_manager");
    expect(html(await Page({ params: Promise.resolve({ id: ava }) }))).toContain("Post adjustment");
    signIn("analyst");
    await expect(Page({ params: Promise.resolve({ id: ava }) })).rejects.toThrow("FORBIDDEN");
    signIn("owner");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: otherOrgMember }) }))).toContain("404");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: "x" }) }))).toContain("404");
    expect(await thrownDigest(Page({ params: Promise.resolve({ id: randomUUID() }) }))).toContain("404");
  });

  it("an excluded member shows the exclusion banner and the opposite action", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/members/[id]/page");
    const m = await makeMember(db, A.orgId, { first: "Banner" });
    await setMemberExclusion(db, { organizationId: A.orgId, memberId: m, excluded: true, reason: "Prefers no outreach", staffUserId: A.users.owner });
    signIn("owner");
    const page = html(await Page({ params: Promise.resolve({ id: m }) }));
    expect(page).toContain("Excluded from automated outreach");
    expect(page).toContain("Prefers no outreach");
    expect(page).toContain("Allow automated outreach again");
  });

  it("retention: classification, flagged members with factor breakdowns, run button for managers only, names hidden without member access", async () => {
    const { default: Page } = await import("@/app/(dashboard)/dashboard/retention/page");
    signIn("owner");
    const owner = html(await Page({ searchParams: sp() }));
    for (const text of ["not a validated churn predictor", "Run risk evaluation now", "Factor breakdown", "Factor recency", "Classification history", "How the score works", "Ava Chen", "Configured · rules v1"]) expect(owner).toContain(text);
    expect(html(await Page({ searchParams: sp({ risk: "declining" }) }))).not.toContain("Ava Chen");
    expect(html(await Page({ searchParams: sp({ studio: A.locId, classType: randomUUID(), risk: "'; drop" }) }))).toContain("Members to look at");
    signIn("analyst");
    const analyst = html(await Page({ searchParams: sp() }));
    expect(analyst).not.toContain("Run risk evaluation now");
    expect(analyst).toContain("needs the campaign management permission");
    expect(analyst).not.toContain("Ava Chen");
    expect(analyst).toContain("Member names are hidden");
    signIn("front_desk");
    await expect(Page({ searchParams: sp() })).rejects.toThrow("FORBIDDEN");
  });
});

describe("server actions (permission, validation, ownership, audit)", () => {
  it("exclusion: managers can; front desk, analysts and signed-out users cannot; bad input is explained and refilled", async () => {
    const { setExclusionAction } = await import("@/app/(dashboard)/dashboard/members/actions");
    const m = await makeMember(db, A.orgId, { first: "ActionExcl" });
    const input = { memberId: m, excluded: "true", reason: "Requested by the member" };
    for (const role of ["front_desk", "analyst", null] as const) {
      signIn(role);
      expect(await setExclusionAction(null, form(input))).toMatchObject({ ok: false, message: "You do not have permission to do that." });
    }
    expect((await db.query("select excluded from members where id = $1", [m])).rows[0]).toEqual({ excluded: false });
    signIn("studio_manager");
    const bad = await setExclusionAction(null, form({ ...input, reason: "x" }));
    expect(bad).toMatchObject({ ok: false, values: { reason: "x" } });
    expect(bad?.message).toMatch(/at least 3 characters/);
    expect(await setExclusionAction(null, form({ ...input, memberId: "not-a-uuid" }))).toMatchObject({ ok: false, message: "Invalid identifier." });
    expect(await setExclusionAction(null, form({ ...input, memberId: otherOrgMember }))).toMatchObject({ ok: false, message: "Member not found." });
    expect(await setExclusionAction(null, form(input))).toEqual({ ok: true, message: "Member excluded from automated outreach." });
    expect((await audits(A.orgId, "member.exclusion_changed")).some((l) => l.entity_id === m && l.actor_user_id === A.users.manager)).toBe(true);
    expect(await setExclusionAction(null, form({ ...input, excluded: "false", reason: "Member changed their mind" }))).toMatchObject({ ok: true, message: expect.stringContaining("eligible") });
    expect((await db.query("select excluded from members where id = $1", [m])).rows[0]).toEqual({ excluded: false });
  });

  it("stamp adjustment and reversal: permission, validation, balance rules and success messages", async () => {
    const { adjustStampsAction, reverseEntryAction } = await import("@/app/(dashboard)/dashboard/members/actions");
    const m = await makeMember(db, A.orgId, { first: "ActionStamps" });
    await enrolled(db, A.orgId, m);
    for (const role of ["front_desk", "analyst", null] as const) {
      signIn(role);
      expect(await adjustStampsAction(null, form({ memberId: m, stamps: "2", reason: "Goodwill gesture" }))).toMatchObject({ ok: false, message: "You do not have permission to do that." });
    }
    signIn("studio_manager");
    expect(await adjustStampsAction(null, form({ memberId: m, stamps: "0", reason: "Goodwill gesture" }))).toMatchObject({ ok: false, message: "Enter a non-zero number of stamps.", values: { stamps: "0" } });
    expect(await adjustStampsAction(null, form({ memberId: m, stamps: "-1", reason: "Goodwill gesture" }))).toMatchObject({ ok: false, message: "That would take the stamp total below zero." });
    expect(await adjustStampsAction(null, form({ memberId: m, stamps: "2", reason: "no" }))).toMatchObject({ ok: false });
    const notEnrolled = await makeMember(db, A.orgId);
    expect(await adjustStampsAction(null, form({ memberId: notEnrolled, stamps: "1", reason: "Welcome gift" }))).toMatchObject({ ok: false, message: "This member is not enrolled in the loyalty program." });
    const ok = await adjustStampsAction(null, form({ memberId: m, stamps: "3", reason: "Goodwill gesture" }));
    expect(ok).toEqual({ ok: true, message: "Adjustment recorded. Lifetime stamps are now 3." });
    const entry = (await db.query<{ id: string }>("select id from loyalty_ledger where member_id = $1", [m])).rows[0].id;

    signIn("front_desk");
    expect(await reverseEntryAction(null, form({ memberId: m, entryId: entry, reason: "Mistake was made" }))).toMatchObject({ ok: false, message: "You do not have permission to do that." });
    signIn("studio_manager");
    expect(await reverseEntryAction(null, form({ memberId: m, entryId: randomUUID(), reason: "Mistake was made" }))).toMatchObject({ ok: false, message: "That ledger entry was not found for this member." });
    expect(await reverseEntryAction(null, form({ memberId: m, entryId: entry, reason: "" }))).toMatchObject({ ok: false });
    expect(await reverseEntryAction(null, form({ memberId: m, entryId: entry, reason: "Mistake was made" }))).toEqual({ ok: true, message: "Entry reversed. Lifetime stamps are now 0." });
    expect(await reverseEntryAction(null, form({ memberId: m, entryId: entry, reason: "Mistake was made" }))).toMatchObject({ ok: false, message: "That entry has already been reversed." });
  });

  it("risk evaluation: campaign managers can run it and see counts; others cannot; repeated clicks are throttled", async () => {
    const { runRiskEvaluationAction } = await import("@/app/(dashboard)/dashboard/retention/actions");
    resetRateLimits();
    for (const role of ["analyst", "front_desk", null] as const) {
      signIn(role);
      expect(await runRiskEvaluationAction()).toMatchObject({ ok: false, message: "You do not have permission to run the risk evaluation." });
    }
    signIn("studio_manager");
    const before = (await audits(A.orgId, "retention.risk_evaluation_run")).length;
    const res = await runRiskEvaluationAction();
    expect(res?.ok).toBe(true);
    expect(res?.message).toMatch(/^Evaluated \d+ members as of \d{4}-\d{2}-\d{2}: \d+ at risk, \d+ declining, \d+ inactive, \d+ healthy, \d+ insufficient history\.$/);
    expect((await audits(A.orgId, "retention.risk_evaluation_run")).length).toBe(before + 1);
    await runRiskEvaluationAction();
    await runRiskEvaluationAction();
    expect(await runRiskEvaluationAction()).toMatchObject({ ok: false, message: expect.stringContaining("Risk was just evaluated") });
    resetRateLimits();
  });
});
