import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attend, attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import {
  createRedemptionToken, enrollReservationInPromotions, getMemberCard, lookupReward, postAdjustment, processAttendanceEvent,
  processPendingAttendance, redeemReward, reverseLedgerEntry, findLedgerDrift, reconcileAccountRewards,
} from "@/modules/loyalty/service";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const award = (orgId: string, attendanceEventId: string, now = NOW) =>
  db.transaction((tx) => processAttendanceEvent(tx, { organizationId: orgId, attendanceEventId, now }));
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const lifetime = async (memberId: string) => (await one<{ n: number }>("select lifetime_stamps as n from loyalty_accounts where member_id=$1", [memberId])).n;

async function setup(opts: Parameters<typeof makeOrg>[1] = {}) {
  const org = await makeOrg(db, opts);
  const memberId = await makeMember(db, org.orgId);
  await enrolled(db, org.orgId, memberId);
  return { org, memberId };
}

describe("earning stamps", () => {
  it("one verified class earns exactly one stamp", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "awarded", stamps: 1, bonusStamps: 0, lifetime: 1 });
    expect(await lifetime(memberId)).toBe(1);
  });

  it("a duplicate source event creates no additional stamp", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    await award(org.orgId, attendanceId);
    expect(await award(org.orgId, attendanceId)).toEqual({ status: "duplicate" });
    expect((await one<{ n: number }>("select count(*)::int n from loyalty_ledger where member_id=$1", [memberId])).n).toBe(1);
    expect(await lifetime(memberId)).toBe(1);
  });

  it("a canceled booking earns no stamp", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, reservationStatus: "canceled" });
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "ineligible", reasons: ["reservation_not_confirmed"] });
    expect(await lifetime(memberId)).toBe(0);
  });

  it("a canceled class earns no stamp", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId, { status: "canceled" });
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "ineligible", reasons: expect.arrayContaining(["class_canceled"]) });
  });

  it("a no-show earns no stamp", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, status: "no_show" });
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "ineligible", reasons: ["not_checked_in"] });
  });

  it("a booking without attendance earns nothing (the batch only evaluates verified check-ins)", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    await book(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    const r = await processPendingAttendance(db, { organizationId: org.orgId, now: NOW });
    expect(r.scanned).toBe(0);
    expect(await lifetime(memberId)).toBe(0);
  });

  it("attendance before enrollment does not count; stamps accrue from enrollment forward", async () => {
    const org = await makeOrg(db);
    const memberId = await makeMember(db, org.orgId);
    const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -30) });
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, occurredAt: addHours(NOW, -30) });
    await enrolled(db, org.orgId, memberId, addHours(NOW, -10));
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "ineligible", reasons: ["before_enrollment"] });
  });

  it("members who never enrolled earn nothing", async () => {
    const org = await makeOrg(db);
    const memberId = await makeMember(db, org.orgId);
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    expect(await award(org.orgId, attendanceId)).toEqual({ status: "not_enrolled" });
  });

  it("enrollment is idempotent and creates one unique account", async () => {
    const org = await makeOrg(db);
    const memberId = await makeMember(db, org.orgId);
    const [a, b] = await Promise.all([enrolled(db, org.orgId, memberId), enrolled(db, org.orgId, memberId)]);
    expect(a.account.id).toBe(b.account.id);
    expect((await one<{ n: number }>("select count(*)::int n from loyalty_accounts where member_id=$1", [memberId])).n).toBe(1);
  });
});

describe("milestones and cycles", () => {
  it("five stamps unlock the grip socks reward; ten unlock the guest pass; the next card starts", async () => {
    const { org, memberId } = await setup();
    const ids = await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 11 });
    for (const [i, id] of ids.entries()) {
      const r = await award(org.orgId, id);
      if (i === 4) expect(r).toMatchObject({ status: "awarded", rewardsIssued: 1 });
      if (i === 9) expect(r).toMatchObject({ status: "awarded", rewardsIssued: 1 });
    }
    const rewards = (await db.query<{ name: string; cycle_number: number }>(
      `select rr.name, ir.cycle_number from issued_rewards ir join reward_rules rr on rr.id = ir.reward_rule_id
        where ir.member_id = $1 order by rr.milestone_stamps`, [memberId])).rows;
    expect(rewards).toEqual([{ name: "Grip socks", cycle_number: 1 }, { name: "Guest pass", cycle_number: 1 }]);
    const card = await db.transaction((tx) => getMemberCard(tx, memberId));
    expect(card).toMatchObject({ lifetimeStamps: 11, currentCycle: 2, currentCycleStamps: 1, completedCycles: 1 });
    expect(card?.nextReward).toEqual({ name: "Grip socks", stampsAway: 4 });
    expect(card?.availableRewards).toHaveLength(2); // issued-but-unredeemed rewards are preserved across cycles
  });

  it("reconciliation never duplicates rewards", async () => {
    const { org, memberId } = await setup();
    for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 5 })) await award(org.orgId, id);
    const acct = await one<{ id: string }>("select id from loyalty_accounts where member_id=$1", [memberId]);
    expect(await db.transaction((tx) => reconcileAccountRewards(tx, acct.id, NOW))).toBe(0);
  });

  it("limited inventory stops issuance and reconciliation issues it after restock", async () => {
    const { org, memberId } = await setup();
    await db.query("update reward_rules set inventory_remaining = 0 where id = $1", [org.socksRuleId]);
    for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 5 })) await award(org.orgId, id);
    expect((await one<{ n: number }>("select count(*)::int n from issued_rewards where member_id=$1", [memberId])).n).toBe(0);
    await db.query("update reward_rules set inventory_remaining = 3 where id = $1", [org.socksRuleId]);
    const acct = await one<{ id: string }>("select id from loyalty_accounts where member_id=$1", [memberId]);
    expect(await db.transaction((tx) => reconcileAccountRewards(tx, acct.id, NOW))).toBe(1);
    expect((await one<{ n: number }>("select inventory_remaining n from reward_rules where id=$1", [org.socksRuleId])).n).toBe(2);
  });
});

describe("double-stamp promotions", () => {
  async function promo(org: TestOrg, over: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.query(
      `insert into promotions (id, organization_id, name, status, starts_at, ends_at, multiplier, max_bonus_stamps_per_member, min_action, terms)
       values ($1,$2,'Double stamps','active',$3,$4,$5,$6,$7,'Demo terms')`,
      [id, org.orgId, addHours(NOW, -100).toISOString(), addHours(NOW, 100).toISOString(),
        over.multiplier ?? 2, over.perMember ?? null, over.minAction ?? "reservation_after_start"]);
    return id;
  }

  it("a double-stamp promotion earns exactly the intended bonus after verified attendance", async () => {
    const { org, memberId } = await setup();
    const promotionId = await promo(org);
    const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -20) });
    const { attendanceId, reservationId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, bookedAt: addHours(NOW, -50), occurredAt: addHours(NOW, -20) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId, now: addHours(NOW, -50) }))).toBe(1);
    expect(await award(org.orgId, attendanceId)).toMatchObject({ status: "awarded", stamps: 1, bonusStamps: 1, lifetime: 2, promotionId });
    const entries = (await db.query<{ entry_type: string; stamps: number }>("select entry_type, stamps from loyalty_ledger where member_id=$1 order by created_at, entry_type", [memberId])).rows;
    expect(entries.map((e) => `${e.entry_type}:${e.stamps}`).sort()).toEqual(["bonus:1", "earn:1"]);
  });

  it("no bonus without a verified attendance (booking alone pays nothing)", async () => {
    const { org, memberId } = await setup();
    await promo(org);
    const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20) });
    const reservationId = await book(db, { orgId: org.orgId, classId, memberId, locId: org.locId, bookedAt: addHours(NOW, -1) });
    await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId, now: NOW }));
    expect(await lifetime(memberId)).toBe(0);
  });

  it("by default only reservations made AFTER the promotion began qualify; any_booking includes earlier ones", async () => {
    const { org, memberId } = await setup();
    await promo(org);
    const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 30) });
    const early = await book(db, { orgId: org.orgId, classId, memberId, locId: org.locId, bookedAt: addHours(NOW, -500) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId: early, now: NOW }))).toBe(0);

    const org2 = await makeOrg(db);
    const m2 = await makeMember(db, org2.orgId);
    await promo(org2, { minAction: "any_booking" });
    const c2 = await makeClass(db, org2.orgId, org2.locId, { startsAt: addHours(NOW, 30) });
    const r2 = await book(db, { orgId: org2.orgId, classId: c2, memberId: m2, locId: org2.locId, bookedAt: addHours(NOW, -500) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org2.orgId, reservationId: r2, now: NOW }))).toBe(1);
  });

  it("overlapping promotions cannot produce an unlimited multiplier", async () => {
    const { org, memberId } = await setup();
    await promo(org, { multiplier: 2 });
    await promo(org, { multiplier: 5 });
    const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -20) });
    const { attendanceId, reservationId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, bookedAt: addHours(NOW, -50), occurredAt: addHours(NOW, -20) });
    await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId, now: addHours(NOW, -50) }));
    expect(await award(org.orgId, attendanceId)).toMatchObject({ lifetime: 2 }); // program ceiling x2, not x5, not stacked
  });

  it("per-member bonus cap is honoured and a stopped promotion still honours existing enrollments", async () => {
    const { org, memberId } = await setup();
    const promotionId = await promo(org, { perMember: 1 });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -30 + i * 2) });
      const { attendanceId, reservationId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, bookedAt: addHours(NOW, -60), occurredAt: addHours(NOW, -30 + i * 2) });
      await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId, now: addHours(NOW, -60) }));
      ids.push(attendanceId);
    }
    await db.query("update promotions set status = 'canceled' where id = $1", [promotionId]); // stopping prevents NEW invitations only
    expect(await award(org.orgId, ids[0])).toMatchObject({ bonusStamps: 1 });
    expect(await award(org.orgId, ids[1])).toMatchObject({ bonusStamps: 0 });
    expect(await lifetime(memberId)).toBe(3);
  });
});

describe("concurrency", () => {
  it("concurrent processing of the same event credits once", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId });
    const results = await Promise.all(Array.from({ length: 6 }, () => award(org.orgId, attendanceId)));
    expect(results.filter((r) => r.status === "awarded")).toHaveLength(1);
    expect(await lifetime(memberId)).toBe(1);
  });

  it("concurrent stamps for one member never duplicate the milestone reward and keep the balance exact", async () => {
    const { org, memberId } = await setup();
    const ids = await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 6 });
    await Promise.all(ids.map((id) => award(org.orgId, id)));
    expect(await lifetime(memberId)).toBe(6);
    expect((await one<{ n: number }>("select count(*)::int n from issued_rewards where member_id=$1", [memberId])).n).toBe(1);
    expect(await db.transaction((tx) => findLedgerDrift(tx, org.orgId))).toEqual([]);
  });

  it("concurrent redemption cannot redeem the same reward twice", async () => {
    const { org, memberId } = await setup();
    for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 5 })) await award(org.orgId, id);
    const rw = await one<{ redemption_code: string }>("select redemption_code from issued_rewards where member_id=$1", [memberId]);
    const staffA = { kind: "staff" as const, userId: org.users.owner };
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      redeemReward(db, staffA, { organizationId: org.orgId, locationId: i % 2 ? org.locId : org.locId2, code: rw.redemption_code, now: NOW })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error === "already_redeemed")).toBe(true);
    expect((await one<{ n: number }>("select count(*)::int n from reward_redemptions where member_id=$1", [memberId])).n).toBe(1);
  });
});

describe("redemption", () => {
  async function withReward(count = 5) {
    const { org, memberId } = await setup();
    for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count })) await award(org.orgId, id);
    const rw = await one<{ id: string; redemption_code: string }>("select id, redemption_code from issued_rewards where member_id=$1 order by issued_at limit 1", [memberId]);
    return { org, memberId, rw };
  }
  const front = (org: TestOrg) => ({ kind: "staff" as const, userId: org.users.frontDeskA });

  it("front desk redeems with a signed QR token; a second attempt is rejected", async () => {
    const { org, rw } = await withReward();
    const token = createRedemptionToken(rw.id, org.orgId, NOW);
    const ok = await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, token, now: NOW });
    expect(ok).toMatchObject({ ok: true, rewardName: "Grip socks", fulfillmentCostCents: 650, fulfillmentTaskId: null });
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, token, now: NOW })).toEqual({ ok: false, error: "already_redeemed" });
    const rec = await one<{ staff_user_id: string; method: string; location_id: string }>("select staff_user_id, method, location_id from reward_redemptions where issued_reward_id = $1", [rw.id]);
    expect(rec).toMatchObject({ staff_user_id: org.users.frontDeskA, method: "qr", location_id: org.locId });
  });

  it("manual code validation works with sloppy input", async () => {
    const { org, rw } = await withReward();
    const sloppy = ` ${rw.redemption_code.toLowerCase().slice(0, 4)}-${rw.redemption_code.toLowerCase().slice(4)} `;
    const look = await lookupReward(db, front(org), { organizationId: org.orgId, code: sloppy });
    expect(look).toMatchObject({ ok: true, reward: { rewardName: "Grip socks", status: "available" } });
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, code: sloppy, now: NOW })).toMatchObject({ ok: true });
  });

  it("expired and tampered tokens are rejected", async () => {
    const { org, rw } = await withReward();
    const token = createRedemptionToken(rw.id, org.orgId, NOW);
    const later = addHours(NOW, 1);
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, token, now: later })).toEqual({ ok: false, error: "token_expired" });
    const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, token: tampered, now: NOW })).toEqual({ ok: false, error: "invalid_token" });
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, token: "garbage", now: NOW })).toEqual({ ok: false, error: "invalid_token" });
  });

  it("a token for another organization cannot be used", async () => {
    const { org, rw } = await withReward();
    const other = await makeOrg(db);
    const token = createRedemptionToken(rw.id, org.orgId, NOW);
    expect(await redeemReward(db, { kind: "staff", userId: other.users.owner }, { organizationId: other.orgId, locationId: other.locId, token, now: NOW })).toEqual({ ok: false, error: "not_found" });
  });

  it("unredeemed rewards past their expiry cannot be redeemed", async () => {
    const { org, rw } = await withReward();
    await db.query("update issued_rewards set expires_at = $2 where id = $1", [rw.id, addHours(NOW, -1).toISOString()]);
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, code: rw.redemption_code, now: NOW })).toEqual({ ok: false, error: "expired" });
  });

  it("location-restricted rewards are refused at other studios", async () => {
    const { org, rw } = await withReward();
    await db.query("update reward_rules set applicable_location_ids = $2::uuid[] where id = $1", [org.socksRuleId, [org.locId2]]);
    expect(await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, code: rw.redemption_code, now: NOW })).toEqual({ ok: false, error: "wrong_location" });
  });

  it("front desk assigned to studio A cannot redeem at studio B (row-level security)", async () => {
    const { org, rw } = await withReward();
    const res = await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId2, code: rw.redemption_code, now: NOW });
    expect(res).toEqual({ ok: false, error: "forbidden" });
    expect((await one<{ status: string }>("select status from issued_rewards where id=$1", [rw.id])).status).toBe("available"); // rolled back
  });

  it("analysts cannot redeem rewards", async () => {
    const { org, rw } = await withReward();
    const res = await redeemReward(db, { kind: "staff", userId: org.users.analyst }, { organizationId: org.orgId, locationId: org.locId, code: rw.redemption_code, now: NOW });
    expect(res.ok).toBe(false);
    expect((await one<{ status: string }>("select status from issued_rewards where id=$1", [rw.id])).status).toBe("available");
  });

  it("class/package rewards create a staff fulfillment task and never claim delivery", async () => {
    const { org, memberId } = await setup();
    for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 10 })) await award(org.orgId, id);
    const guest = await one<{ redemption_code: string }>(
      "select ir.redemption_code from issued_rewards ir join reward_rules rr on rr.id=ir.reward_rule_id where ir.member_id=$1 and rr.reward_type='guest_pass'", [memberId]);
    const res = await redeemReward(db, front(org), { organizationId: org.orgId, locationId: org.locId, code: guest.redemption_code, now: NOW });
    expect(res).toMatchObject({ ok: true });
    const task = await one<{ status: string; instructions: string }>("select status, instructions from fulfillment_tasks where member_id=$1", [memberId]);
    expect(task.status).toBe("open");
    expect(task.instructions).toMatch(/Not delivered automatically/);
  });
});

describe("corrections (append-only ledger)", () => {
  it("the ledger cannot be edited or deleted", async () => {
    const { org, memberId } = await setup();
    const [id] = await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 1 });
    await award(org.orgId, id);
    await expect(db.query("update loyalty_ledger set stamps = 99 where member_id=$1", [memberId])).rejects.toThrow(/append-only/);
    await expect(db.query("delete from loyalty_ledger where member_id=$1", [memberId])).rejects.toThrow(/append-only/);
  });

  it("a reversal posts a compensating entry, voids unearned rewards, and can only happen once", async () => {
    const { org, memberId } = await setup();
    const ids = await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 5 });
    for (const id of ids) await award(org.orgId, id);
    expect((await one<{ n: number }>("select count(*)::int n from issued_rewards where member_id=$1 and status='available'", [memberId])).n).toBe(1);
    const entry = await one<{ id: string }>("select id from loyalty_ledger where attendance_event_id=$1", [ids[4]]);
    const res = await db.transaction((tx) => reverseLedgerEntry(tx, { organizationId: org.orgId, entryId: entry.id, reason: "Duplicate check-in", staffUserId: org.users.manager }));
    expect(res).toMatchObject({ lifetime: 4, rewardsVoided: 1 });
    const rows = (await db.query<{ entry_type: string; stamps: number }>("select entry_type, stamps from loyalty_ledger where member_id=$1 order by created_at", [memberId])).rows;
    expect(rows).toHaveLength(6); // history preserved, plus one compensating entry
    expect(rows.at(-1)).toEqual({ entry_type: "reversal", stamps: -1 });
    expect(await lifetime(memberId)).toBe(4);
    await expect(db.transaction((tx) => reverseLedgerEntry(tx, { organizationId: org.orgId, entryId: entry.id, reason: "again", staffUserId: org.users.manager }))).rejects.toThrow(/already been reversed/);
    expect(await db.transaction((tx) => findLedgerDrift(tx, org.orgId))).toEqual([]);
  });

  it("staff adjustments are ledgered with a reason and cannot make the balance negative", async () => {
    const { org, memberId } = await setup();
    const acct = await one<{ id: string }>("select id from loyalty_accounts where member_id=$1", [memberId]);
    const up = await db.transaction((tx) => postAdjustment(tx, { organizationId: org.orgId, accountId: acct.id, stampsDelta: 5, reason: "Goodwill", staffUserId: org.users.manager, now: NOW }));
    expect(up).toMatchObject({ lifetime: 5, rewardsIssued: 1 });
    await expect(db.transaction((tx) => postAdjustment(tx, { organizationId: org.orgId, accountId: acct.id, stampsDelta: -9, reason: "oops", staffUserId: org.users.manager }))).rejects.toThrow(/negative/);
    await expect(db.transaction((tx) => postAdjustment(tx, { organizationId: org.orgId, accountId: acct.id, stampsDelta: 1, reason: " ", staffUserId: org.users.manager }))).rejects.toThrow(/reason/i);
  });
});

describe("batch processing", () => {
  it("never rescans ineligible events, re-evaluates when attendance is later verified", async () => {
    const { org, memberId } = await setup();
    const classId = await makeClass(db, org.orgId, org.locId);
    const { attendanceId } = await attend(db, { orgId: org.orgId, classId, memberId, locId: org.locId, verified: false });
    expect((await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).scanned).toBe(0); // unverified: not evaluated

    await db.query("update attendance_events set verified = true where id = $1", [attendanceId]);
    expect(await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).toMatchObject({ scanned: 1, awarded: 1 });
    expect((await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).scanned).toBe(0); // evaluated once

    const early = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, early, addHours(NOW, -1));
    const c2 = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -40) });
    await attend(db, { orgId: org.orgId, classId: c2, memberId: early, locId: org.locId, occurredAt: addHours(NOW, -40) });
    expect(await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).toMatchObject({ scanned: 1, ineligible: 1 });
    expect((await processPendingAttendance(db, { organizationId: org.orgId, now: NOW })).scanned).toBe(0); // ineligible is remembered
  });

  it("is bounded by limit and makes progress across runs", async () => {
    const { org, memberId } = await setup();
    await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count: 7 });
    expect(await processPendingAttendance(db, { organizationId: org.orgId, limit: 3, now: NOW })).toMatchObject({ scanned: 3, awarded: 3 });
    expect(await processPendingAttendance(db, { organizationId: org.orgId, limit: 10, now: NOW })).toMatchObject({ scanned: 4, awarded: 4 });
    expect(await lifetime(memberId)).toBe(7);
  });
});

describe("eligibility configuration end to end", () => {
  it("class-type restricted programs only reward matching classes", async () => {
    const { org, memberId } = await setup();
    const reformer = await makeClassType(db, org.orgId, "Reformer");
    const other = await makeClassType(db, org.orgId, "Other");
    await db.query("update loyalty_programs set eligibility = $2::jsonb where id = $1", [org.programId, JSON.stringify({ class_type_ids: [reformer] })]);
    const c1 = await makeClass(db, org.orgId, org.locId, { classTypeId: reformer });
    const c2 = await makeClass(db, org.orgId, org.locId, { classTypeId: other, startsAt: addHours(NOW, -30) });
    const a1 = await attend(db, { orgId: org.orgId, classId: c1, memberId, locId: org.locId });
    const a2 = await attend(db, { orgId: org.orgId, classId: c2, memberId, locId: org.locId, occurredAt: addHours(NOW, -30) });
    expect((await award(org.orgId, a1.attendanceId)).status).toBe("awarded");
    expect(await award(org.orgId, a2.attendanceId)).toMatchObject({ status: "ineligible", reasons: ["class_type_excluded"] });
  });
});
