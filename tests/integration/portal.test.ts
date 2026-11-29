import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attend, attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { addDays, addHours, zonedToUtc } from "@/lib/time";
import { resetRateLimits } from "@/lib/security/rate-limit";
import { sha256, signToken, verifyToken } from "@/lib/security/crypto";
import { isAllowedBookingUrl } from "@/lib/security/urls";
import { issueMemberLinkToken, issueMemberSessionToken, verifyMemberLinkToken } from "@/lib/auth/session";
import { MockProvider, ProviderError, type MessageProvider } from "@/modules/notifications/providers";
import { enrollReservationInPromotions, lookupReward, postAdjustment, processAttendanceEvent, redeemReward } from "@/modules/loyalty/service";
import {
  CONSENT_TEXT_VERSION, ENROLL_GENERIC_MESSAGE, ENROLL_RATE_LIMITS, confirmMemberForAccess, enrollByIdentity, getPortalHome, getPreferences, getRedeemPass,
  history, listDemoMembers, listRewards, loadEnrollPage, loadMessagingBasics, recommendedClasses, resolveDemoMember, setPreferredStudio, updateConsent,
  type EnrollInput,
} from "@/modules/loyalty/portal";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());
beforeEach(() => resetRateLimits());

const asMember = <T,>(memberId: string, fn: Parameters<typeof withActor<T>>[2]) => withActor(db, { kind: "member", memberId } satisfies Actor, fn);
const rows = async <T,>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const one = async <T,>(sql: string, params: unknown[] = []) => (await rows<T>(sql, params))[0];
const award = (orgId: string, attendanceEventId: string) => db.transaction((tx) => processAttendanceEvent(tx, { organizationId: orgId, attendanceEventId, now: NOW }));

/** A member with `stamps` verified, processed attendances (so the real engine issued any rewards). */
async function memberWithStamps(org: TestOrg, stamps: number, over: Parameters<typeof makeMember>[2] = {}) {
  const memberId = await makeMember(db, org.orgId, { locId: org.locId, ...over });
  await enrolled(db, org.orgId, memberId);
  if (stamps > 0) for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: stamps })) await award(org.orgId, id);
  return memberId;
}

// ===========================================================================
describe("home: card, rewards, attendance, promotions", () => {
  let A: TestOrg, B: TestOrg;
  let m1: string, m2: string, mB: string;
  beforeAll(async () => {
    A = await makeOrg(db);
    B = await makeOrg(db);
    m1 = await memberWithStamps(A, 6, { first: "Alex" });
    m2 = await memberWithStamps(A, 1, { first: "Blair" });
    mB = await memberWithStamps(B, 5, { first: "Casey" });
  });

  it("builds the card from the member's own ledger: earned, ready reward and future milestone are distinct", async () => {
    const home = await asMember(m1, (tx) => getPortalHome(tx, m1, NOW));
    expect(home).not.toBeNull();
    expect(home!.member).toMatchObject({ firstName: "Alex", organizationId: A.orgId, preferredStudioName: "Studio a" });
    expect(home!.enrolled).toBe(true);
    expect(home!.account?.code).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{6}$/);
    expect(home!.card).toMatchObject({ lifetimeStamps: 6, currentCycle: 1, currentCycleStamps: 6, completedCycles: 0 });
    expect(home!.card!.slots.map((s) => s.state)).toEqual(["earned", "earned", "earned", "earned", "reward_ready", "earned", "ahead", "ahead", "ahead", "milestone_ahead"]);
    expect(home!.card!.next).toMatchObject({ name: "Guest pass", stampsAway: 4, text: "4 more stamps to guest pass" });
    expect(home!.eligibleAttendance).toBe(6);
    expect(home!.rewards.available.map((r) => r.name)).toEqual(["Grip socks"]);
  });

  it("a member who has not enrolled sees no card and no attendance, but is told so", async () => {
    const lonely = await makeMember(db, A.orgId);
    const home = await asMember(lonely, (tx) => getPortalHome(tx, lonely, NOW));
    expect(home).toMatchObject({ enrolled: false, account: null, card: null, eligibleAttendance: 0 });
  });

  it("eligible attendance counts 'earn' entries and excludes ones that were reversed", async () => {
    const m = await memberWithStamps(A, 3);
    const first = await one<{ id: string }>("select id from loyalty_ledger where member_id = $1 and entry_type = 'earn' order by created_at, id limit 1", [m]);
    const { reverseLedgerEntry } = await import("@/modules/loyalty/service");
    await db.transaction((tx) => reverseLedgerEntry(tx, { organizationId: A.orgId, entryId: first.id, reason: "internal: duplicate check-in", staffUserId: A.users.owner }));
    const home = await asMember(m, (tx) => getPortalHome(tx, m, NOW));
    expect(home!.eligibleAttendance).toBe(2);
    expect(home!.card!.lifetimeStamps).toBe(2);
  });

  describe("isolation (row-level security under the member actor)", () => {
    it("a member cannot read another member's home, rewards, history, preferences or reward screen", async () => {
      const reward = (await asMember(m1, (tx) => listRewards(tx, m1, NOW))).available[0];
      expect(reward).toBeTruthy(); // not a vacuous pass: the owner sees it
      await asMember(m2, async (tx) => {
        expect(await getPortalHome(tx, m1, NOW)).toBeNull();
        expect((await listRewards(tx, m1, NOW)).all).toEqual([]);
        expect((await history(tx, m1)).total).toBe(0);
        expect(await getPreferences(tx, m1)).toBeNull();
        expect(await getRedeemPass(tx, { memberId: m1, organizationId: A.orgId, issuedRewardId: reward.id, now: NOW })).toBeNull();
        // ...even when the caller lies about whose reward it is
        expect(await getRedeemPass(tx, { memberId: m2, organizationId: A.orgId, issuedRewardId: reward.id, now: NOW })).toBeNull();
        for (const t of ["loyalty_ledger", "issued_rewards", "loyalty_accounts", "reservations", "attendance_events", "communication_preferences"])
          expect((await tx.query<{ n: number }>(`select count(*)::int n from ${t} where member_id = $1`, [m1])).rows[0].n).toBe(0);
        expect((await tx.query<{ n: number }>("select count(*)::int n from members where id = $1", [m1])).rows[0].n).toBe(0);
      });
    });

    it("a member of another organization sees nothing of this one", async () => {
      await asMember(mB, async (tx) => {
        expect(await getPortalHome(tx, m1, NOW)).toBeNull();
        expect((await listRewards(tx, m1, NOW)).all).toEqual([]);
        expect((await tx.query<{ n: number }>("select count(*)::int n from locations where organization_id = $1", [A.orgId])).rows[0].n).toBe(0);
        expect((await tx.query<{ n: number }>("select count(*)::int n from reward_rules where organization_id = $1", [A.orgId])).rows[0].n).toBe(0);
      });
      const own = await asMember(mB, (tx) => getPortalHome(tx, mB, NOW));
      expect(own!.member.firstName).toBe("Casey");
      expect(own!.rewards.available).toHaveLength(1);
    });
  });

  describe("promotions", () => {
    let P: TestOrg, member: string;
    const promo = async (org: TestOrg, name: string, over: { starts?: Date; ends?: Date; status?: string; eligibility?: object; selector?: object } = {}) => {
      const id = randomUUID();
      await db.query(
        `insert into promotions (id, organization_id, name, status, starts_at, ends_at, multiplier, min_action, terms, member_eligibility, class_selector)
         values ($1,$2,$3,$4,$5,$6,2,'reservation_after_start',$7,$8::jsonb,$9::jsonb)`,
        [id, org.orgId, name, over.status ?? "active", (over.starts ?? addHours(NOW, -100)).toISOString(), (over.ends ?? addHours(NOW, 100)).toISOString(),
          `Terms of ${name}`, JSON.stringify(over.eligibility ?? {}), JSON.stringify(over.selector ?? {})]);
      return id;
    };
    beforeAll(async () => {
      P = await makeOrg(db);
      member = await memberWithStamps(P, 0);
    });

    it("lists enrolled and open-to-everyone promotions with their terms; hides ended, draft, restricted-and-unenrolled and other tenants' ones", async () => {
      await promo(P, "Double stamps (booked)", { eligibility: { segment: "vip" } });
      await promo(P, "Open to all", { selector: { class_ids: [randomUUID()] } }); // open to everyone, but this member has no booking under it yet
      // restricted AND bound to a class this member never booked: not enrolled, so it must stay hidden
      await promo(P, "Restricted not booked", { eligibility: { segment: "vip" }, selector: { class_ids: [randomUUID()] } });
      await promo(P, "Window over", { starts: addHours(NOW, -200), ends: addHours(NOW, -1) });
      await promo(P, "Not started", { starts: addHours(NOW, 5), ends: addHours(NOW, 100) });
      await promo(P, "Draft", { status: "draft" });
      await promo(A, "Other tenant promo");
      const classId = await makeClass(db, P.orgId, P.locId, { startsAt: addHours(NOW, 30) });
      const reservationId = await book(db, { orgId: P.orgId, classId, memberId: member, locId: P.locId, bookedAt: addHours(NOW, -10) });
      expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: P.orgId, reservationId, now: NOW }))).toBeGreaterThanOrEqual(1);

      const home = await asMember(member, (tx) => getPortalHome(tx, member, NOW));
      const byName = Object.fromEntries(home!.promotions.map((p) => [p.name, p]));
      expect(Object.keys(byName).sort()).toEqual(["Double stamps (booked)", "Open to all"].sort());
      expect(byName["Double stamps (booked)"]).toMatchObject({ status: "enrolled", multiplier: 2, enrolledClasses: 1, upcomingEnrolledClasses: 1, terms: "Terms of Double stamps (booked)" });
      expect(byName["Open to all"]).toMatchObject({ status: "eligible", enrolledClasses: 0, terms: "Terms of Open to all" });
    });
  });
});

// ===========================================================================
describe("rewards and the desk screen", () => {
  let A: TestOrg;
  beforeAll(async () => {
    A = await makeOrg(db);
  });

  it("the redeem pass carries a signed 15-minute token and the short code, and staff can resolve the token", async () => {
    const m = await memberWithStamps(A, 5);
    const reward = (await asMember(m, (tx) => listRewards(tx, m, NOW))).available[0];
    const pass = await asMember(m, (tx) => getRedeemPass(tx, { memberId: m, organizationId: A.orgId, issuedRewardId: reward.id, now: NOW }));
    expect(pass).not.toBeNull();
    expect(pass!.ttlSeconds).toBe(15 * 60);
    expect(pass!.tokenExpiresAt.getTime()).toBe(NOW.getTime() + 15 * 60_000);
    expect(pass!.reward.redemptionCodeDisplay).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(pass!.reward.redemptionCodeDisplay.replace("-", "")).toBe(reward.redemptionCode);
    const v = verifyToken<{ rid: string; org: string }>(pass!.token, "reward-redeem", NOW);
    expect(v.ok && v.payload).toMatchObject({ rid: reward.id, org: A.orgId });
    expect(verifyToken(pass!.token, "reward-redeem", new Date(NOW.getTime() + 16 * 60_000))).toMatchObject({ ok: false, reason: "expired" });
    expect(verifyToken(pass!.token, "member-session", NOW).ok).toBe(false); // purpose-bound
    // the staff lookup accepts exactly this token
    const staff = { kind: "staff" as const, userId: A.users.frontDeskA };
    expect(await lookupReward(db, staff, { organizationId: A.orgId, token: pass!.token, now: NOW })).toMatchObject({ ok: true, reward: { issuedRewardId: reward.id } });
  });

  it("after the desk redeems it, the reward moves to 'used' and the desk screen no longer opens", async () => {
    const m = await memberWithStamps(A, 5);
    const reward = (await asMember(m, (tx) => listRewards(tx, m, NOW))).available[0];
    const out = await redeemReward(db, { kind: "staff", userId: A.users.frontDeskA }, { organizationId: A.orgId, locationId: A.locId, code: reward.redemptionCode, now: NOW });
    expect(out.ok).toBe(true);
    const view = await asMember(m, (tx) => listRewards(tx, m, NOW));
    expect(view.available).toEqual([]);
    expect(view.redeemed).toHaveLength(1);
    expect(view.redeemed[0]).toMatchObject({ status: "redeemed", redeemedAtStudio: "Studio a", name: "Grip socks" });
    expect(await asMember(m, (tx) => getRedeemPass(tx, { memberId: m, organizationId: A.orgId, issuedRewardId: reward.id, now: NOW }))).toBeNull();
  });

  it("an elapsed expiry date counts as expired even before the expiry job runs; withdrawn rewards are listed with the expired ones", async () => {
    const m = await memberWithStamps(A, 10); // socks + guest pass
    await db.query("update issued_rewards set expires_at = $2 where member_id = $1 and cycle_number = 1 and reward_rule_id = $3", [m, addDays(NOW, -1).toISOString(), A.socksRuleId]);
    await db.query("update issued_rewards set status = 'voided', void_reason = 'stamps reversed' where member_id = $1 and reward_rule_id = $2", [m, A.guestRuleId]);
    const view = await asMember(m, (tx) => listRewards(tx, m, NOW));
    expect(view.available).toEqual([]);
    expect(view.expired.map((r) => [r.name, r.status]).sort()).toEqual([["Grip socks", "expired"], ["Guest pass", "voided"]]);
    for (const r of view.all) expect(await asMember(m, (tx) => getRedeemPass(tx, { memberId: m, organizationId: A.orgId, issuedRewardId: r.id, now: NOW }))).toBeNull();
  });

  it("an unknown reward id yields no pass", async () => {
    const m = await memberWithStamps(A, 0);
    expect(await asMember(m, (tx) => getRedeemPass(tx, { memberId: m, organizationId: A.orgId, issuedRewardId: randomUUID(), now: NOW }))).toBeNull();
  });

  it("shows which studios a reward applies to", async () => {
    const m = await memberWithStamps(A, 5);
    await db.query("update reward_rules set applicable_location_ids = $2::uuid[] where id = $1", [A.socksRuleId, [A.locId2]]);
    const [r] = (await asMember(m, (tx) => listRewards(tx, m, NOW))).available;
    expect(r.studios).toEqual(["Studio b"]);
    await db.query("update reward_rules set applicable_location_ids = null where id = $1", [A.socksRuleId]);
  });
});

// ===========================================================================
describe("history", () => {
  let A: TestOrg, m: string;
  beforeAll(async () => {
    A = await makeOrg(db);
    m = await memberWithStamps(A, 6, { first: "Hist" });
  });

  it("paginates the stamp ledger newest first", async () => {
    const p1 = await asMember(m, (tx) => history(tx, m, { page: 1, pageSize: 4 }));
    const p2 = await asMember(m, (tx) => history(tx, m, { page: 2, pageSize: 4 }));
    expect([p1.total, p1.pageCount, p1.entries.length, p2.entries.length]).toEqual([6, 2, 4, 2]);
    const all = [...p1.entries, ...p2.entries];
    expect(all.map((e) => e.at.getTime())).toEqual([...all.map((e) => e.at.getTime())].sort((a, b) => b - a));
    expect(new Set(all.map((e) => e.id)).size).toBe(6);
    expect(all.every((e) => e.kind === "stamp" && e.stamps === 1 && e.studio === "Studio a")).toBe(true);
    // out-of-range pages are clamped, not an error
    expect((await asMember(m, (tx) => history(tx, m, { page: 99, pageSize: 4 }))).page).toBe(2);
    expect((await asMember(m, (tx) => history(tx, m, { page: -3, pageSize: 4 }))).page).toBe(1);
  });

  it("includes reward redemptions in the same timeline", async () => {
    const reward = (await asMember(m, (tx) => listRewards(tx, m, NOW))).available[0];
    await redeemReward(db, { kind: "staff", userId: A.users.frontDeskA }, { organizationId: A.orgId, locationId: A.locId, code: reward.redemptionCode, now: NOW });
    const h = await asMember(m, (tx) => history(tx, m, { page: 1, pageSize: 20 }));
    expect(h.total).toBe(7);
    expect(h.entries[0]).toMatchObject({ kind: "redemption", title: "Reward used: Grip socks", studio: "Studio a", stamps: null });
  });

  it("shows the class type as the title, shows promotion bonuses by name, and never leaks staff-typed adjustment notes", async () => {
    const A2 = await makeOrg(db);
    const mem = await memberWithStamps(A2, 0);
    const typeId = await makeClassType(db, A2.orgId, "Signature Reformer");
    const promotionId = randomUUID();
    await db.query(
      `insert into promotions (id, organization_id, name, status, starts_at, ends_at, multiplier, terms) values ($1,$2,'Quiet Tuesday x2','active',$3,$4,2,'t')`,
      [promotionId, A2.orgId, addHours(NOW, -100).toISOString(), addHours(NOW, 100).toISOString()]);
    const classId = await makeClass(db, A2.orgId, A2.locId, { startsAt: addHours(NOW, -20), classTypeId: typeId });
    const { attendanceId, reservationId } = await attend(db, { orgId: A2.orgId, classId, memberId: mem, locId: A2.locId, bookedAt: addHours(NOW, -50), occurredAt: addHours(NOW, -20) });
    await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: A2.orgId, reservationId, now: addHours(NOW, -50) }));
    await award(A2.orgId, attendanceId);
    const acct = await one<{ id: string }>("select id from loyalty_accounts where member_id = $1", [mem]);
    await db.transaction((tx) => postAdjustment(tx, { organizationId: A2.orgId, accountId: acct.id, stampsDelta: 1, reason: "internal: comp after complaint from member", staffUserId: A2.users.owner, now: NOW }));

    const h = await asMember(mem, (tx) => history(tx, mem, { pageSize: 20 }));
    const byKind = Object.fromEntries(h.entries.map((e) => [e.kind, e]));
    expect(byKind.stamp).toMatchObject({ title: "Signature Reformer", stamps: 1, studio: "Studio a" });
    expect(byKind.bonus).toMatchObject({ title: "Signature Reformer", stamps: 1, note: "Bonus: Quiet Tuesday x2" });
    expect(byKind.adjustment).toMatchObject({ title: "Studio adjustment", stamps: 1, note: null });
    expect(JSON.stringify(h)).not.toMatch(/internal|complaint/i);
  });

  it("an empty history is an empty page, not an error", async () => {
    const fresh = await memberWithStamps(A, 0);
    expect(await asMember(fresh, (tx) => history(tx, fresh))).toMatchObject({ entries: [], total: 0, page: 1, pageCount: 1 });
  });
});

// ===========================================================================
describe("recommended classes", () => {
  const TZ = "America/Chicago";
  let R: TestOrg, other: TestOrg;
  let r1: string;
  const at = (dayOffset: number, hour: number) => zonedToUtc(2026, 3, 11 + dayOffset, hour, 0, TZ);
  const ids: Record<string, string> = {};
  const hosts = ["oakcliffpilates.com", "arketa.com"];
  const run = async (member = r1, brandingScheduleUrl: string | null = null) =>
    recommendedClasses(db, { organizationId: R.orgId, memberId: member, now: NOW, tz: TZ, brandingScheduleUrl, allowedHosts: hosts });
  const idsOf = (res: Awaited<ReturnType<typeof run>>) => new Set(res.classes.map((c) => c.classId));

  beforeAll(async () => {
    R = await makeOrg(db);
    other = await makeOrg(db);
    r1 = await makeMember(db, R.orgId, { locId: R.locId });
    await enrolled(db, R.orgId, r1);
    await db.query(
      "insert into member_attendance_profiles (organization_id, member_id, as_of, preferred_location_id, preferred_hours, preferred_weekdays) values ($1,$2,'2026-03-10',$3,$4::int[],$5::int[])",
      [R.orgId, r1, R.locId, [10], [4]]);
    const others = await Promise.all([1, 2, 3].map(() => makeMember(db, R.orgId)));

    const cls = async (key: string, over: Parameters<typeof makeClass>[3] & { locId?: string } = {}) => {
      ids[key] = await makeClass(db, R.orgId, over.locId ?? R.locId, over);
      return ids[key];
    };
    await cls("ok", { startsAt: at(1, 10), bookingUrl: "https://www.arketa.com/class/ok" });
    await cls("noLink", { startsAt: at(2, 10) });
    await cls("badLink", { startsAt: at(3, 10), bookingUrl: "https://evil.example/book?x=1" });
    await cls("httpLink", { startsAt: at(4, 10), bookingUrl: "http://www.arketa.com/insecure" });
    await cls("full", { startsAt: at(1, 10), capacity: 2 });
    await cls("canceled", { startsAt: at(1, 10), status: "canceled" });
    await cls("booked", { startsAt: at(1, 10) });
    await cls("waitlisted", { startsAt: at(2, 10) });
    await cls("studioB", { startsAt: at(1, 10), locId: R.locId2 });
    await cls("evening", { startsAt: at(1, 18) });
    await cls("tooLate", { startsAt: addDays(NOW, 8) });
    await cls("past", { startsAt: addHours(NOW, -20) });
    await cls("restricted", { startsAt: at(3, 10), capacity: 10, bookable: 1 });
    await cls("canceledByMe", { startsAt: at(4, 10) });
    await cls("waitlistOnly", { startsAt: at(5, 10), capacity: 2 });
    // headcounts
    for (const m of others.slice(0, 2)) await book(db, { orgId: R.orgId, classId: ids.full, memberId: m, locId: R.locId });
    await book(db, { orgId: R.orgId, classId: ids.restricted, memberId: others[0], locId: R.locId });
    await book(db, { orgId: R.orgId, classId: ids.waitlistOnly, memberId: others[0], locId: R.locId });
    for (const m of others.slice(1)) await book(db, { orgId: R.orgId, classId: ids.waitlistOnly, memberId: m, locId: R.locId, status: "waitlisted" });
    // the member's own state
    await book(db, { orgId: R.orgId, classId: ids.booked, memberId: r1, locId: R.locId });
    await book(db, { orgId: R.orgId, classId: ids.waitlisted, memberId: r1, locId: R.locId, status: "waitlisted" });
    await book(db, { orgId: R.orgId, classId: ids.canceledByMe, memberId: r1, locId: R.locId, status: "canceled" });
    // another tenant with an identical schedule: must never leak in
    ids.otherTenant = await makeClass(db, other.orgId, other.locId, { startsAt: at(1, 10), bookingUrl: "https://www.arketa.com/other" });
  });

  it("suggests classes at the preferred studio and usual hour with spots left, and excludes full, canceled, already-booked and out-of-window ones", async () => {
    const res = await run();
    expect(res.basis).toMatchObject({ kind: "studio_and_hours", studioName: "Studio a", hours: [10] });
    expect(idsOf(res)).toEqual(new Set([ids.ok, ids.noLink, ids.badLink, ids.httpLink, ids.canceledByMe, ids.waitlistOnly]));
    for (const excluded of ["full", "canceled", "booked", "waitlisted", "studioB", "evening", "tooLate", "past", "restricted", "otherTenant"])
      expect(idsOf(res).has(ids[excluded]), `${excluded} must not be suggested`).toBe(false);
    for (const c of res.classes) expect(c.spotsLeft).toBeGreaterThanOrEqual(1);
  });

  it("counts only confirmed bookings against capacity (waitlisted people do not hold spots) and uses bookable capacity", async () => {
    const res = await run();
    expect(res.classes.find((c) => c.classId === ids.waitlistOnly)?.spotsLeft).toBe(1); // capacity 2, one confirmed, two waitlisted
    expect(res.classes.find((c) => c.classId === ids.ok)?.spotsLeft).toBe(10);
  });

  it("a canceled booking by the member does not hide the class (they can re-book)", async () => {
    expect(idsOf(await run()).has(ids.canceledByMe)).toBe(true);
  });

  it("emits a booking link only when it is verified (https, allowed host); otherwise none", async () => {
    const res = await run();
    const link = (key: string) => res.classes.find((c) => c.classId === ids[key])!.link;
    expect(link("ok")).toEqual({ url: "https://www.arketa.com/class/ok", source: "class" });
    expect(link("noLink")).toBeNull();
    expect(link("badLink")).toBeNull();
    expect(link("httpLink")).toBeNull();
    for (const c of res.classes) expect(c.link === null || isAllowedBookingUrl(c.link.url, hosts)).toBe(true);
  });

  it("falls back to a verified studio schedule page, then the organization schedule page, never to an invented URL", async () => {
    await db.query("update locations set schedule_url = 'https://oakcliffpilates.com/bishop-arts' where id = $1", [R.locId]);
    let res = await run();
    expect(res.classes.find((c) => c.classId === ids.noLink)!.link).toEqual({ url: "https://oakcliffpilates.com/bishop-arts", source: "studio" });
    expect(res.classes.find((c) => c.classId === ids.ok)!.link?.source).toBe("class");
    await db.query("update locations set schedule_url = 'https://evil.example/s' where id = $1", [R.locId]);
    res = await run(r1, "https://www.oakcliffpilates.com/");
    expect(res.classes.find((c) => c.classId === ids.noLink)!.link).toEqual({ url: "https://www.oakcliffpilates.com/", source: "organization" });
    res = await run(r1, "https://evil.example/");
    expect(res.classes.every((c) => c.link === null || c.link.source === "class")).toBe(true);
    await db.query("update locations set schedule_url = null where id = $1", [R.locId]);
  });

  it("with a studio but no usual hours it suggests classes at that studio at any hour", async () => {
    const m = await makeMember(db, R.orgId, { locId: R.locId });
    const res = await run(m);
    expect(res.basis).toMatchObject({ kind: "studio_only", hours: [] });
    expect(idsOf(res).has(ids.evening)).toBe(true);
    expect(idsOf(res).has(ids.studioB)).toBe(false);
  });

  it("with no preferred studio and no history it suggests nothing and says why", async () => {
    const m = await makeMember(db, R.orgId);
    expect(await run(m)).toMatchObject({ classes: [], basis: { kind: "no_preferences", studioId: null } });
  });

  it("the member's chosen studio wins over the studio derived from history", async () => {
    const m = await makeMember(db, R.orgId, { locId: R.locId2 });
    await db.query("insert into member_attendance_profiles (organization_id, member_id, as_of, preferred_location_id, preferred_hours) values ($1,$2,'2026-03-10',$3,$4::int[])", [R.orgId, m, R.locId, [10]]);
    const res = await run(m);
    expect(res.basis.studioName).toBe("Studio b");
    expect(idsOf(res)).toEqual(new Set([ids.studioB]));
  });

  it("ranks matches on a usual weekday first and respects the limit", async () => {
    const res = await recommendedClasses(db, { organizationId: R.orgId, memberId: r1, now: NOW, tz: TZ, brandingScheduleUrl: null, allowedHosts: hosts, limit: 2 });
    expect(res.classes).toHaveLength(2);
    const dow = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
    expect(dow(res.classes[0].startsAt)).toBe("Thu"); // preferred weekday 4 = Thursday
    expect(res.classes[0].reasons).toContain("A day you usually come");
  });

  it("a member of another organization is never given this organization's classes", async () => {
    const outsider = await makeMember(db, other.orgId, { locId: other.locId });
    const res = await recommendedClasses(db, { organizationId: other.orgId, memberId: outsider, now: NOW, tz: TZ, brandingScheduleUrl: null, allowedHosts: hosts });
    expect(res.classes.every((c) => c.classId === ids.otherTenant)).toBe(true);
    // asking for this org's data with a member who is not in it yields nothing
    const cross = await recommendedClasses(db, { organizationId: R.orgId, memberId: outsider, now: NOW, tz: TZ, brandingScheduleUrl: null, allowedHosts: hosts });
    expect(cross.classes).toEqual([]);
  });

  it("reads the allowed link hosts from the organization's messaging configuration", async () => {
    const cfg = await asMember(r1, (tx) => loadMessagingBasics(tx, R.orgId));
    expect(cfg.allowedLinkHosts).toEqual(expect.arrayContaining(["oakcliffpilates.com", "arketa.com"]));
  });
});

// ===========================================================================
describe("preferences: consent and preferred studio", () => {
  let A: TestOrg, B: TestOrg;
  let m1: string, m2: string, mB: string;
  beforeAll(async () => {
    A = await makeOrg(db);
    B = await makeOrg(db);
    m1 = await makeMember(db, A.orgId, { email: "pref.one@example.test", phone: "+12145550111" });
    m2 = await makeMember(db, A.orgId, { email: "pref.two@example.test", phone: "+12145550222" });
    mB = await makeMember(db, B.orgId);
  });
  const pref = (member: string, channel: string) =>
    one<{ status: string; source: string | null; consent_text_version: string | null }>("select status, source, consent_text_version from communication_preferences where member_id = $1 and channel = $2 and category = 'promotional'", [member, channel]);

  it("records an explicit opt-in with source 'member_portal' and the wording version, and audits it", async () => {
    expect(await pref(m1, "email")).toBeUndefined(); // default is no consent
    const r = await updateConsent(db, { organizationId: A.orgId, memberId: m1, channel: "email", status: "opted_in", now: NOW });
    expect(r).toEqual({ ok: true, status: "opted_in", blockedByHardSuppression: false });
    expect(await pref(m1, "email")).toEqual({ status: "opted_in", source: "member_portal", consent_text_version: CONSENT_TEXT_VERSION });
    const view = await asMember(m1, (tx) => getPreferences(tx, m1));
    expect(view!.email).toMatchObject({ status: "opted_in", source: "member_portal", textVersion: CONSENT_TEXT_VERSION, hasAddress: true });
    expect(view!.email.maskedAddress).not.toContain("pref.one");
    expect(view!.sms.status).toBe("unknown");
    const a = await one<{ metadata: Record<string, unknown>; actor_member_id: string; actor_type: string }>(
      "select metadata, actor_member_id, actor_type from audit_logs where organization_id = $1 and action = 'consent.updated' and entity_id = $2", [A.orgId, m1]);
    expect(a).toMatchObject({ actor_type: "member", actor_member_id: m1, metadata: { channel: "email", status: "opted_in", consent_text_version: CONSENT_TEXT_VERSION } });
    expect(JSON.stringify(a.metadata)).not.toContain("example.test"); // identifiers and counts only
  });

  it("opting out suppresses the address; opting back in lifts the member's own unsubscribe suppression; email and SMS are independent", async () => {
    await updateConsent(db, { organizationId: A.orgId, memberId: m1, channel: "sms", status: "opted_in", now: NOW });
    await updateConsent(db, { organizationId: A.orgId, memberId: m1, channel: "email", status: "opted_out", now: NOW });
    expect((await pref(m1, "email"))!.status).toBe("opted_out");
    expect((await pref(m1, "sms"))!.status).toBe("opted_in");
    const hash = sha256("pref.one@example.test");
    expect((await rows("select 1 from suppression_lists where organization_id = $1 and channel = 'email' and address_hash = $2", [A.orgId, hash])).length).toBe(1);
    await updateConsent(db, { organizationId: A.orgId, memberId: m1, channel: "email", status: "opted_in", now: NOW });
    expect((await pref(m1, "email"))!.status).toBe("opted_in");
    expect((await rows("select 1 from suppression_lists where organization_id = $1 and channel = 'email' and address_hash = $2", [A.orgId, hash])).length).toBe(0);
  });

  it("a bounce suppression is never lifted by opting in; the member is told", async () => {
    const m = await makeMember(db, A.orgId, { email: "bounced@example.test" });
    await db.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'bounce')", [A.orgId, sha256("bounced@example.test")]);
    expect(await updateConsent(db, { organizationId: A.orgId, memberId: m, channel: "email", status: "opted_in", now: NOW })).toMatchObject({ ok: true, blockedByHardSuppression: true });
    expect((await rows("select 1 from suppression_lists where organization_id = $1 and address_hash = $2", [A.orgId, sha256("bounced@example.test")])).length).toBe(1);
  });

  it("only the acting member's rows change", async () => {
    await db.query(
      `insert into communication_preferences (organization_id, member_id, channel, category, status, source) values ($1,$2,'email','promotional','opted_in','booking')`, [A.orgId, m2]);
    const before = await rows("select * from communication_preferences where member_id <> $1 order by id", [m1]);
    await updateConsent(db, { organizationId: A.orgId, memberId: m1, channel: "email", status: "opted_out", now: NOW });
    expect(await rows("select * from communication_preferences where member_id <> $1 order by id", [m1])).toEqual(before);
    expect((await pref(m2, "email"))!.status).toBe("opted_in");
  });

  it("the database refuses a member writing consent for someone else or for another tenant", async () => {
    const blocked = async (p: Promise<unknown>) => {
      try {
        const res = (await p) as { rows: unknown[] } | undefined;
        expect(res?.rows ?? []).toEqual([]);
      } catch (e) {
        expect((e as { code?: string }).code).toMatch(/^(42501|23505)$/); // RLS violation (or unique clash after RLS hid the row)
      }
    };
    const ins = (org: string, member: string) => `insert into communication_preferences (organization_id, member_id, channel, category, status) values ('${org}','${member}','sms','promotional','opted_in')`;
    await blocked(asMember(m1, (tx) => tx.query(ins(A.orgId, m2))));
    await blocked(asMember(m1, (tx) => tx.query(ins(B.orgId, m1))));
    await blocked(asMember(m1, (tx) => tx.query("update communication_preferences set status = 'opted_out' where member_id = $1 returning id", [m2])));
    await blocked(asMember(mB, (tx) => tx.query("update communication_preferences set status = 'opted_in' where member_id = $1 returning id", [m1])));
    expect((await pref(m2, "email"))!.status).toBe("opted_in");
  });

  it("refuses to opt in a channel with no address on file", async () => {
    const noEmail = await makeMember(db, A.orgId, { email: null, phone: null });
    expect(await updateConsent(db, { organizationId: A.orgId, memberId: noEmail, channel: "email", status: "opted_in" })).toEqual({ ok: false, error: "no_address" });
    expect(await updateConsent(db, { organizationId: A.orgId, memberId: noEmail, channel: "sms", status: "opted_in" })).toEqual({ ok: false, error: "no_address" });
    expect(await pref(noEmail, "email")).toBeUndefined();
    // opting OUT never needs an address
    expect(await updateConsent(db, { organizationId: A.orgId, memberId: noEmail, channel: "email", status: "opted_out" })).toMatchObject({ ok: true });
  });

  it("a member of another organization cannot be given consent rows in this one", async () => {
    await expect(updateConsent(db, { organizationId: A.orgId, memberId: mB, channel: "email", status: "opted_in" })).resolves.toEqual({ ok: false, error: "forbidden" });
    expect(await pref(mB, "email")).toBeUndefined();
  });

  describe("preferred studio", () => {
    it("a member cannot update their own member row through the database (so the narrow trusted setter is the only path)", async () => {
      const res = await asMember(m1, (tx) => tx.query("update members set preferred_location_id = $2 where id = $1 returning id", [m1, A.locId2]));
      expect(res.rows).toEqual([]); // no row-level write policy for members: nothing changes
      expect((await one<{ preferred_location_id: string | null }>("select preferred_location_id from members where id = $1", [m1])).preferred_location_id).toBeNull();
    });

    it("sets only preferred_location_id for that member, to a studio of the same organization", async () => {
      const beforeOthers = await rows("select * from members where id <> $1 order by id", [m1]);
      const beforeSelf = await one<Record<string, unknown>>("select * from members where id = $1", [m1]);
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: A.locId2 })).toEqual({ ok: true });
      const after = await one<Record<string, unknown>>("select * from members where id = $1", [m1]);
      const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(beforeSelf[k]));
      expect(changed.sort()).toEqual(["preferred_location_id", "updated_at"]);
      expect(after.preferred_location_id).toBe(A.locId2);
      expect(await rows("select * from members where id <> $1 order by id", [m1])).toEqual(beforeOthers);
      expect((await asMember(m1, (tx) => getPreferences(tx, m1)))!.preferredStudioId).toBe(A.locId2);
    });

    it("refuses a studio of another organization, an unknown studio, and another tenant's member", async () => {
      await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: A.locId });
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: B.locId })).toEqual({ ok: false });
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: randomUUID() })).toEqual({ ok: false });
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: mB, locationId: A.locId })).toEqual({ ok: false });
      expect((await one<{ preferred_location_id: string }>("select preferred_location_id from members where id = $1", [m1])).preferred_location_id).toBe(A.locId);
      expect((await one<{ preferred_location_id: string | null }>("select preferred_location_id from members where id = $1", [mB])).preferred_location_id).toBeNull();
    });

    it("an inactive studio cannot be chosen; 'no preference' clears the choice; every change is audited", async () => {
      await db.query("update locations set is_active = false where id = $1", [A.locId2]);
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: A.locId2 })).toEqual({ ok: false });
      await db.query("update locations set is_active = true where id = $1", [A.locId2]);
      expect(await setPreferredStudio(db, { organizationId: A.orgId, memberId: m1, locationId: null })).toEqual({ ok: true });
      expect((await one<{ preferred_location_id: string | null }>("select preferred_location_id from members where id = $1", [m1])).preferred_location_id).toBeNull();
      expect((await rows("select 1 from audit_logs where organization_id = $1 and action = 'member.preferred_studio_updated' and entity_id = $2", [A.orgId, m1])).length).toBeGreaterThanOrEqual(2);
    });

    it("lists only active studios of the member's own organization", async () => {
      const view = await asMember(m1, (tx) => getPreferences(tx, m1));
      expect(view!.studios.map((s) => s.id).sort()).toEqual([A.locId, A.locId2].sort());
    });
  });
});

// ===========================================================================
describe("public enrollment", () => {
  let E: TestOrg, F: TestOrg;
  let slugE: string, jane: string, mock: MockProvider;
  const issueLink = (m: string, o: string, ttl: number) => issueMemberLinkToken(m, o, ttl);
  const base = (over: Partial<EnrollInput> = {}): EnrollInput => ({
    slug: slugE, email: "jane.doe@example.test", phoneLast4: "1234", acceptedTerms: true, ip: "203.0.113.7", now: NOW,
    issueLink, appUrl: "https://app.example.test", provider: mock, ...over,
  });
  const GENERIC = { status: "accepted", message: ENROLL_GENERIC_MESSAGE };
  const notifications = (member: string) => rows<{ kind: string; channel: string; provider: string; status: string; template_key: string; suppression_reason: string | null }>(
    "select kind, channel, provider, status, template_key, suppression_reason from notifications where member_id = $1 order by created_at", [member]);

  beforeAll(async () => {
    E = await makeOrg(db);
    F = await makeOrg(db);
    slugE = (await one<{ slug: string }>("select slug from organizations where id = $1", [E.orgId])).slug;
    jane = await makeMember(db, E.orgId, { first: "Jane", email: "Jane.Doe@Example.test", phone: "+1 (214) 555-1234" });
  });
  beforeEach(() => {
    mock = new MockProvider("mock-email", "email");
  });

  it("a match enrols the member (idempotently), emails a transactional secure link via the mock provider, awards nothing, and audits it", async () => {
    const r = await enrollByIdentity(db, base({ email: "  JANE.DOE@example.TEST " })); // case-insensitive
    expect(r).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(1);
    expect(mock.sent[0]).toMatchObject({ channel: "email", to: "jane.doe@example.test" });
    expect(mock.sent[0].body).toMatch(/https:\/\/app\.example\.test\/member\/access\/[\w-]+\.[\w-]+/);
    expect(mock.sent[0].body).toContain("Hi Jane");
    expect(await notifications(jane)).toEqual([{ kind: "transactional", channel: "email", provider: "mock", status: "sent", template_key: "member_secure_link", suppression_reason: null }]);
    expect((await rows("select 1 from loyalty_accounts where member_id = $1", [jane])).length).toBe(1);
    expect((await rows("select 1 from loyalty_ledger where member_id = $1", [jane])).length).toBe(0); // no historical stamps
    const a = await one<{ metadata: Record<string, unknown> }>("select metadata from audit_logs where organization_id = $1 and action = 'member.secure_link_requested' and entity_id = $2", [E.orgId, jane]);
    expect(a.metadata).toMatchObject({ via: "enroll_form", terms_accepted: true });
    expect(JSON.stringify(a.metadata)).not.toMatch(/example\.test|member\/access/); // never the address or the link
    const n = await one<{ error: string | null }>("select error from notifications where member_id = $1", [jane]);
    expect(n.error).toBeNull();
  });

  it("the response is identical for a match, an unknown email, a wrong phone and an unknown studio", async () => {
    const ghost = await makeMember(db, E.orgId, { email: "ghost.member@example.test", phone: "+12145559999" });
    const results = [
      await enrollByIdentity(db, base({ ip: "198.51.100.1", email: "jane.doe@example.test" })),
      await enrollByIdentity(db, base({ ip: "198.51.100.2", email: "nobody.at.all@example.test" })),
      await enrollByIdentity(db, base({ ip: "198.51.100.3", email: "ghost.member@example.test", phoneLast4: "0000" })),
      await enrollByIdentity(db, base({ ip: "198.51.100.4", slug: "no-such-studio" })),
    ];
    for (const r of results) expect(r).toEqual(GENERIC);
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1); // byte-identical, same keys
    // ...yet only the real match did any work
    expect(await notifications(ghost)).toEqual([]);
    expect((await rows("select 1 from loyalty_accounts where member_id = $1", [ghost])).length).toBe(0);
    expect(mock.sent.filter((m) => m.to === "ghost.member@example.test")).toHaveLength(0);
    expect(mock.sent.filter((m) => m.to === "nobody.at.all@example.test")).toHaveLength(0);
  });

  it("a wrong last-4 never sends, never enrols and never reveals that the email exists", async () => {
    const m = await makeMember(db, E.orgId, { email: "wrong.phone@example.test", phone: "+12145551111" });
    for (const bad of ["1110", "0000", "1112"]) expect(await enrollByIdentity(db, base({ email: "wrong.phone@example.test", phoneLast4: bad, ip: `192.0.2.${bad}` }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(0);
    expect((await rows("select 1 from loyalty_accounts where member_id = $1", [m])).length).toBe(0);
    // the right digits work (sanity: the negative cases above were not trivially failing)
    resetRateLimits();
    expect(await enrollByIdentity(db, base({ email: "wrong.phone@example.test", phoneLast4: "1111", ip: "192.0.2.99" }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(1);
  });

  it("looks the member up only inside the studio named by the slug (cross-tenant)", async () => {
    const outsider = await makeMember(db, F.orgId, { email: "tenant.f@example.test", phone: "+12145557777" });
    expect(await enrollByIdentity(db, base({ email: "tenant.f@example.test", phoneLast4: "7777" }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(0);
    expect(await notifications(outsider)).toEqual([]);
    expect((await rows("select 1 from loyalty_accounts where member_id = $1", [outsider])).length).toBe(0);
    // and a link minted for studio E can only ever name studio E
    await enrollByIdentity(db, base({ email: "jane.doe@example.test", ip: "192.0.2.50" }));
    const token = /\/member\/access\/([\w.-]+)/.exec(mock.sent[0]?.body ?? "")?.[1];
    if (token) expect(verifyMemberLinkToken(token)).toMatchObject({ ok: true, payload: { m: jane, o: E.orgId } });
  });

  it("a repeat request inside the dedupe window does not email twice, and enrolment stays a single account", async () => {
    const m = await makeMember(db, E.orgId, { email: "twice@example.test", phone: "+12145550303" });
    await enrollByIdentity(db, base({ email: "twice@example.test", phoneLast4: "0303", ip: "192.0.2.61" }));
    await enrollByIdentity(db, base({ email: "twice@example.test", phoneLast4: "0303", ip: "192.0.2.62", now: new Date(NOW.getTime() + 60_000) }));
    expect(mock.sent).toHaveLength(1);
    expect((await notifications(m))).toHaveLength(1);
    await enrollByIdentity(db, base({ email: "twice@example.test", phoneLast4: "0303", ip: "192.0.2.63", now: new Date(NOW.getTime() + 30 * 60_000) })); // new window: fresh link
    expect(mock.sent).toHaveLength(2);
    expect((await rows("select 1 from loyalty_accounts where member_id = $1", [m])).length).toBe(1);
  });

  it("does nothing for two members who share the same email and last four digits (ambiguous)", async () => {
    const a = await makeMember(db, E.orgId, { email: "shared@example.test", phone: "+12145550404" });
    const b = await makeMember(db, E.orgId, { email: "shared@example.test", phone: "+13125550404" });
    expect(await enrollByIdentity(db, base({ email: "shared@example.test", phoneLast4: "0404", ip: "192.0.2.71" }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(0);
    expect((await rows("select 1 from loyalty_accounts where member_id in ($1,$2)", [a, b])).length).toBe(0);
  });

  it("answers the same way when the studio has no active loyalty program", async () => {
    const G = await makeOrg(db);
    await db.query("update loyalty_programs set status = 'archived' where organization_id = $1", [G.orgId]);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [G.orgId])).slug;
    const m = await makeMember(db, G.orgId, { email: "np@example.test", phone: "+12145550505" });
    expect(await enrollByIdentity(db, base({ slug, email: "np@example.test", phoneLast4: "0505", ip: "192.0.2.81" }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(0);
    expect(await notifications(m)).toEqual([]);
  });

  it("honours hard suppressions (bounce) but not a promotional unsubscribe, for the transactional link", async () => {
    const bounced = await makeMember(db, E.orgId, { email: "bounce@example.test", phone: "+12145550606" });
    await db.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'bounce')", [E.orgId, sha256("bounce@example.test")]);
    expect(await enrollByIdentity(db, base({ email: "bounce@example.test", phoneLast4: "0606", ip: "192.0.2.91" }))).toEqual(GENERIC);
    expect(mock.sent).toHaveLength(0);
    expect(await notifications(bounced)).toMatchObject([{ status: "suppressed", suppression_reason: "suppressed", kind: "transactional" }]);

    const unsub = await makeMember(db, E.orgId, { email: "unsub@example.test", phone: "+12145550707" });
    await db.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'unsubscribe')", [E.orgId, sha256("unsub@example.test")]);
    await enrollByIdentity(db, base({ email: "unsub@example.test", phoneLast4: "0707", ip: "192.0.2.92" }));
    expect(mock.sent).toHaveLength(1);
    expect(await notifications(unsub)).toMatchObject([{ status: "sent" }]);
  });

  it("a provider failure is recorded without the address or message, and the member still gets the generic answer", async () => {
    const m = await makeMember(db, E.orgId, { email: "fail@example.test", phone: "+12145550808" });
    mock.failNext = new ProviderError("smtp exploded for fail@example.test", true);
    expect(await enrollByIdentity(db, base({ email: "fail@example.test", phoneLast4: "0808", ip: "192.0.2.101" }))).toEqual(GENERIC);
    const n = await one<{ status: string; error: string }>("select status, error from notifications where member_id = $1", [m]);
    expect(n).toEqual({ status: "failed", error: "send_failed" });
  });

  it("a live (non-mock) provider sends nothing unless live messaging is explicitly enabled", async () => {
    const m = await makeMember(db, E.orgId, { email: "live@example.test", phone: "+12145550909" });
    const live: MessageProvider = { name: "resend", channel: "email", mode: "live", send: async () => { throw new Error("must not be called"); } };
    expect(await enrollByIdentity(db, base({ email: "live@example.test", phoneLast4: "0909", ip: "192.0.2.111", provider: live }))).toEqual(GENERIC);
    expect(await notifications(m)).toMatchObject([{ status: "suppressed", suppression_reason: "live_sending_disabled", provider: "resend" }]);
  });

  describe("input validation and rate limits", () => {
    it("rejects a missing terms acceptance, a malformed email and malformed digits without sending anything", async () => {
      expect(await enrollByIdentity(db, base({ acceptedTerms: false }))).toMatchObject({ status: "invalid", errors: { acceptedTerms: expect.any(String) } });
      expect(await enrollByIdentity(db, base({ email: "not-an-email" }))).toMatchObject({ status: "invalid", errors: { email: expect.any(String) } });
      expect(await enrollByIdentity(db, base({ phoneLast4: "12" }))).toMatchObject({ status: "invalid", errors: { phoneLast4: expect.any(String) } });
      expect(await enrollByIdentity(db, base({ slug: "../../etc/passwd" }))).toMatchObject({ status: "invalid", errors: { slug: expect.any(String) } });
      expect(mock.sent).toHaveLength(0);
    });

    it("limits requests per email address, whether or not the address exists", async () => {
      for (const email of ["jane.doe@example.test", "nobody.limit@example.test"]) {
        const out: string[] = [];
        for (let i = 0; i < ENROLL_RATE_LIMITS.email.limit + 2; i++) out.push((await enrollByIdentity(db, base({ email, phoneLast4: "9999", ip: `10.1.${email.length}.${i}` }))).status);
        expect(out).toEqual([...Array(ENROLL_RATE_LIMITS.email.limit).fill("accepted"), "rate_limited", "rate_limited"]);
        resetRateLimits();
      }
    });

    it("limits requests per client address across different emails", async () => {
      const out: string[] = [];
      for (let i = 0; i < ENROLL_RATE_LIMITS.ip.limit + 1; i++) out.push((await enrollByIdentity(db, base({ email: `scan${i}@example.test`, ip: "10.2.2.2" }))).status);
      expect(out.slice(0, ENROLL_RATE_LIMITS.ip.limit).every((s) => s === "accepted")).toBe(true);
      expect(out.at(-1)).toBe("rate_limited");
      const limited = await enrollByIdentity(db, base({ email: "another@example.test", ip: "10.2.2.2" }));
      expect(limited).toMatchObject({ status: "rate_limited" });
      expect((limited as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
      // a different client is unaffected
      expect((await enrollByIdentity(db, base({ email: "another@example.test", ip: "10.2.2.3" }))).status).toBe("accepted");
    });

    it("a rate-limited request does no work at all", async () => {
      const m = await makeMember(db, E.orgId, { email: "limited@example.test", phone: "+12145551010" });
      for (let i = 0; i < ENROLL_RATE_LIMITS.email.limit; i++) await enrollByIdentity(db, base({ email: "limited@example.test", phoneLast4: "0000", ip: `10.3.0.${i}` }));
      const r = await enrollByIdentity(db, base({ email: "limited@example.test", phoneLast4: "1010", ip: "10.3.0.99" }));
      expect(r.status).toBe("rate_limited");
      expect(mock.sent).toHaveLength(0);
      expect((await rows("select 1 from loyalty_accounts where member_id = $1", [m])).length).toBe(0);
    });
  });

  describe("demonstration panel", () => {
    it("shows the would-be link only for a matched member of a demonstration studio, and only when asked for", async () => {
      const m = await makeMember(db, E.orgId, { email: "demo.link@example.test", phone: "+12145551212" });
      const matched = await enrollByIdentity(db, base({ email: "demo.link@example.test", phoneLast4: "1212", ip: "10.4.0.1", exposeDemoLink: true }));
      expect(matched).toMatchObject({ status: "accepted", message: ENROLL_GENERIC_MESSAGE, demoLink: expect.stringMatching(/^\/member\/access\//) });
      const tok = (matched as { demoLink: string }).demoLink.replace("/member/access/", "");
      expect(verifyMemberLinkToken(tok)).toMatchObject({ ok: true, payload: { m, o: E.orgId } });
      expect(await enrollByIdentity(db, base({ email: "nobody.demo@example.test", ip: "10.4.0.2", exposeDemoLink: true }))).toEqual(GENERIC);
      const off = await enrollByIdentity(db, base({ email: "demo.link@example.test", phoneLast4: "1212", ip: "10.4.0.3", now: new Date(NOW.getTime() + 3600_000) }));
      expect(off).toEqual(GENERIC);
      expect("demoLink" in off).toBe(false);
    });

    it("never exposes the link for a non-demonstration organization, even when asked", async () => {
      const P = await makeOrg(db);
      await db.query("update organizations set is_demo = false where id = $1", [P.orgId]);
      const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [P.orgId])).slug;
      await makeMember(db, P.orgId, { email: "prod@example.test", phone: "+12145551313" });
      const r = await enrollByIdentity(db, base({ slug, email: "prod@example.test", phoneLast4: "1313", ip: "10.4.1.1", exposeDemoLink: true }));
      expect(r).toEqual(GENERIC);
      expect("demoLink" in r).toBe(false);
      expect(mock.sent).toHaveLength(1); // the real path still emailed it
    });
  });

  describe("the enrollment page data", () => {
    it("summarises the program, rewards and published terms from the database", async () => {
      await db.query("update loyalty_programs set terms = 'Published terms text', stamps_per_class = 1 where organization_id = $1", [E.orgId]);
      const d = await loadEnrollPage(db, slugE);
      expect(d!.org).toMatchObject({ id: E.orgId, slug: slugE });
      expect(d!.program).toMatchObject({ name: "Test Card", cycleLength: 10, stampsPerClass: 1, terms: "Published terms text", historicalCreditCutoff: null });
      expect(d!.program!.rewards.map((r) => [r.name, r.milestoneStamps])).toEqual([["Grip socks", 5], ["Guest pass", 10]]);
    });
    it("is null for an unknown or malformed slug, and has no program when none is active", async () => {
      expect(await loadEnrollPage(db, "no-such-studio")).toBeNull();
      expect(await loadEnrollPage(db, "../etc")).toBeNull();
      const G = await makeOrg(db);
      await db.query("update loyalty_programs set status = 'draft' where organization_id = $1", [G.orgId]);
      const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [G.orgId])).slug;
      expect((await loadEnrollPage(db, slug))!.program).toBeNull();
    });
    it("does not describe a suspended organization", async () => {
      const S = await makeOrg(db);
      await db.query("update organizations set status = 'suspended' where id = $1", [S.orgId]);
      const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [S.orgId])).slug;
      expect(await loadEnrollPage(db, slug)).toBeNull();
    });
  });
});

// ===========================================================================
describe("secure link tokens", () => {
  const m = randomUUID(), o = randomUUID();

  it("round-trips: an issued link verifies and carries only the member and organization ids", () => {
    const t = issueMemberLinkToken(m, o, 3600);
    const v = verifyMemberLinkToken(t);
    expect(v.ok && v.payload).toMatchObject({ m, o });
    expect(Object.keys(v.ok ? v.payload : {}).sort()).toEqual(["exp", "m", "o", "p"]);
  });

  it("expires", () => {
    const t = issueMemberLinkToken(m, o, 3600);
    expect(verifyToken(t, "member-link", new Date(Date.now() + 3601_000))).toMatchObject({ ok: false, reason: "expired" });
    expect(verifyMemberLinkToken(issueMemberLinkToken(m, o, -10))).toMatchObject({ ok: false, reason: "expired" });
  });

  it("detects tampering with the payload (another member or organization), the signature, or the structure", () => {
    const t = issueMemberLinkToken(m, o, 3600);
    const [body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), m: randomUUID() })).toString("base64url");
    expect(verifyMemberLinkToken(`${forged}.${sig}`)).toMatchObject({ ok: false, reason: "bad_signature" });
    expect(verifyMemberLinkToken(`${body}.${sig.slice(0, -2)}AA`).ok).toBe(false);
    expect(verifyMemberLinkToken(`${body}.${sig}.extra`)).toMatchObject({ ok: false, reason: "malformed" });
    for (const junk of ["", "x", "a.b", "....", "{}"]) expect(verifyMemberLinkToken(junk).ok).toBe(false);
  });

  it("is purpose-bound: a link is not a session, a session is not a link, a reward QR is neither", () => {
    const link = issueMemberLinkToken(m, o, 3600);
    const session = issueMemberSessionToken(m, o);
    expect(verifyToken(link, "member-session").ok).toBe(false);
    expect(verifyMemberLinkToken(session).ok).toBe(false);
    expect(verifyMemberLinkToken(signToken({ rid: m, org: o }, "reward-redeem", 900)).ok).toBe(false);
    expect(verifyMemberLinkToken(signToken({ m, o, ch: "email" }, "unsubscribe", 900)).ok).toBe(false);
    expect(verifyToken(session, "member-session").ok).toBe(true);
  });

  it("the access route's database check rejects a validly signed link for a member that does not exist, or in another organization", async () => {
    const A = await makeOrg(db);
    const B = await makeOrg(db);
    const real = await makeMember(db, A.orgId, { first: "Real" });
    expect(await confirmMemberForAccess(db, real, A.orgId)).toEqual({ firstName: "Real" });
    expect(await confirmMemberForAccess(db, real, B.orgId)).toBeNull(); // member belongs to another tenant
    expect(await confirmMemberForAccess(db, randomUUID(), A.orgId)).toBeNull();
    expect(await confirmMemberForAccess(db, "not-a-uuid", A.orgId)).toBeNull();
    await db.query("update organizations set status = 'suspended' where id = $1", [A.orgId]);
    expect(await confirmMemberForAccess(db, real, A.orgId)).toBeNull(); // suspended studio
  });
});

// ===========================================================================
describe("demonstration sign-in helpers", () => {
  it("lists only enrolled synthetic members of demonstration organizations and refuses real members", async () => {
    const D = await makeOrg(db);
    const demoIds: string[] = [];
    for (const stamps of [0, 1, 2, 3, 5, 7, 9]) {
      const m = await memberWithStamps(D, stamps);
      await db.query("update members set is_demo = true where id = $1", [m]);
      demoIds.push(m);
    }
    const realEnrolled = await memberWithStamps(D, 4); // is_demo = false
    const notEnrolled = await makeMember(db, D.orgId);
    await db.query("update members set is_demo = true where id = $1", [notEnrolled]);

    const list = await listDemoMembers(db, 6);
    const picked = new Set(list.map((x) => x.id));
    expect(list.length).toBeGreaterThan(0);
    expect(list.length).toBeLessThanOrEqual(6);
    expect(picked.has(realEnrolled)).toBe(false);
    expect(picked.has(notEnrolled)).toBe(false);
    for (const x of list) expect(demoIds).toContain(x.id);
    expect(list.map((x) => x.lifetimeStamps)).toEqual([...list.map((x) => x.lifetimeStamps)].sort((a, b) => b - a));

    expect(await resolveDemoMember(db, demoIds[3])).toEqual({ memberId: demoIds[3], organizationId: D.orgId });
    expect(await resolveDemoMember(db, realEnrolled)).toBeNull();
    expect(await resolveDemoMember(db, notEnrolled)).toBeNull();
    expect(await resolveDemoMember(db, "nope")).toBeNull();
    await db.query("update organizations set is_demo = false where id = $1", [D.orgId]);
    expect(await resolveDemoMember(db, demoIds[3])).toBeNull(); // a demo member of a non-demo organization is refused
  });
});
