import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attend, attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { addHours } from "@/lib/time";
import {
  createRedemptionToken, enrollReservationInPromotions, postAdjustment, processAttendanceEvent, processPendingAttendance, redeemReward,
  type RedeemError,
} from "@/modules/loyalty/service";
import {
  AdminError, REDEEM_ERROR_MESSAGES, completeFulfillmentTask, createPromotion, createRewardRule, endPromotion, fieldErrors, formDataToObject,
  listIssuedRewards, listOpenFulfillmentTasks, listPromotions, listRecentRedemptions, listRewardRules, lookupForDesk, parseRedemptionInput,
  programSchema, promotionPhase, promotionSchema, rewardRuleSchema, updateProgram, updateRewardRule, type RewardRuleInput,
} from "@/modules/loyalty/admin";
import { loyaltyOverview, weekStarts } from "@/modules/reporting/loyalty";
import { campaignReportRows, revenueSummary } from "@/modules/reporting/revenue";
import { createCampaign } from "@/modules/campaigns/service";
import { reconcileCampaignAttribution } from "@/modules/attribution/service";

let db: Database;
let A: TestOrg;
let B: TestOrg;
let m: { socksRedeemed: string; guestRedeemed: string; lapsed: string; voided: string; live: string; restricted: string };
let restrictedRuleId: string;
let guestTaskId: string;
const owner = (o: TestOrg): Extract<Actor, { kind: "staff" }> => ({ kind: "staff", userId: o.users.owner });
const frontDesk = (o: TestOrg): Extract<Actor, { kind: "staff" }> => ({ kind: "staff", userId: o.users.frontDeskA });
const manager = (o: TestOrg): Extract<Actor, { kind: "staff" }> => ({ kind: "staff", userId: o.users.manager });
const codeOf = async (memberId: string, rule?: string) =>
  (await db.query<{ redemption_code: string }>(
    "select redemption_code from issued_rewards where member_id = $1 and ($2::uuid is null or reward_rule_id = $2) order by issued_at limit 1", [memberId, rule ?? null])).rows[0].redemption_code;
const audits = async (orgId: string, action: string) =>
  (await db.query<{ actor_user_id: string; entity_id: string; metadata: Record<string, unknown> }>(
    "select actor_user_id, entity_id, metadata from audit_logs where organization_id = $1 and action = $2 order by created_at, id", [orgId, action])).rows;

async function earn(org: TestOrg, memberId: string, count: number) {
  await enrolled(db, org.orgId, memberId);
  for (const id of await attendMany(db, { orgId: org.orgId, memberId, locId: org.locId, count }))
    await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: org.orgId, attendanceEventId: id, now: NOW }));
}

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);

  const first = await makeMember(db, A.orgId, { first: "Ana" });
  await earn(A, first, 10); // issues grip socks (5) and guest pass (10)
  const lapsed = await makeMember(db, A.orgId, { first: "Lapsed" });
  await earn(A, lapsed, 5);
  const voided = await makeMember(db, A.orgId, { first: "Voided" });
  await earn(A, voided, 5);
  const live = await makeMember(db, A.orgId, { first: "Livia" });
  await earn(A, live, 5);
  const restricted = await makeMember(db, A.orgId, { first: "Rita" });
  const racct = await enrolled(db, A.orgId, restricted);
  await db.query("update issued_rewards set issued_at = $2 where organization_id = $1", [A.orgId, addHours(NOW, -30).toISOString()]);

  restrictedRuleId = randomUUID();
  await db.query(
    `insert into reward_rules (id, organization_id, program_id, name, reward_type, milestone_stamps, fulfillment_cost_cents, retail_value_cents, applicable_location_ids)
     values ($1,$2,$3,'Studio B tee','merchandise',3,900,3000,$4::uuid[])`, [restrictedRuleId, A.orgId, A.programId, [A.locId2]]);
  await db.query(
    `insert into issued_rewards (organization_id, account_id, member_id, reward_rule_id, cycle_number, redemption_code, fulfillment_cost_cents, retail_value_cents, issued_at)
     values ($1,$2,$3,$4,1,'RESTRICT1',900,3000,$5)`, [A.orgId, racct.account.id, restricted, restrictedRuleId, addHours(NOW, -20).toISOString()]);

  // Redeem Ana's two rewards: socks (no task) and guest pass (creates a staff task).
  const o = owner(A);
  expect((await redeemReward(db, o, { organizationId: A.orgId, locationId: A.locId, code: await codeOf(first, A.socksRuleId), now: addHours(NOW, -3) })).ok).toBe(true);
  const guest = await redeemReward(db, o, { organizationId: A.orgId, locationId: A.locId, code: await codeOf(first, A.guestRuleId), now: addHours(NOW, -2) });
  expect(guest).toMatchObject({ ok: true });
  guestTaskId = (guest as { fulfillmentTaskId: string }).fulfillmentTaskId;
  await db.query("update issued_rewards set expires_at = $2 where member_id = $1", [lapsed, addHours(NOW, -1).toISOString()]);
  await db.query("update issued_rewards set status = 'voided', void_reason = 'test' where member_id = $1", [voided]);
  m = { socksRedeemed: first, guestRedeemed: first, lapsed, voided, live, restricted };

  // Organization B: same shape, different data. Nothing of it may ever show up for A.
  const bm = await makeMember(db, B.orgId, { first: "Bella" });
  await earn(B, bm, 10);
  await db.query("update reward_rules set name = 'B-ONLY-REWARD' where organization_id = $1 and reward_type = 'grip_socks'", [B.orgId]);
  await db.query("update issued_rewards set issued_at = $2 where organization_id = $1", [B.orgId, addHours(NOW, -30).toISOString()]);
});
afterAll(async () => db.close());

// ---------------------------------------------------------------------------
describe("redemption desk input", () => {
  it("a typed short code is normalised", () => {
    expect(parseRedemptionInput("k7m 2-xq9")).toEqual({ code: "K7M2XQ9" });
    expect(parseRedemptionInput("  ABCD2345 \n")).toEqual({ code: "ABCD2345" });
  });
  it("a scanned QR token (contains a dot) is detected, with scanner whitespace stripped", () => {
    const t = createRedemptionToken(randomUUID(), randomUUID());
    expect(parseRedemptionInput(`${t}\r\n`)).toEqual({ token: t });
    expect(parseRedemptionInput(`  ${t}  `)).toEqual({ token: t });
  });
  it("a QR that encodes a URL is unwrapped", () => {
    const t = createRedemptionToken(randomUUID(), randomUUID());
    expect(parseRedemptionInput(`https://app.example.test/redeem?token=${t}`)).toEqual({ token: t });
    expect(parseRedemptionInput(`https://app.example.test/r/${t}`)).toEqual({ token: t });
  });
  it("empty, symbol-only and oversize input is rejected", () => {
    expect(parseRedemptionInput("")).toBeNull();
    expect(parseRedemptionInput("   ")).toBeNull();
    expect(parseRedemptionInput("---")).toBeNull();
    expect(parseRedemptionInput("x".repeat(5000))).toBeNull();
    expect(parseRedemptionInput("https://")).toBeNull();
  });
  it("every RedeemError has its own human message", () => {
    const keys: RedeemError[] = ["already_redeemed", "expired", "voided", "wrong_location", "token_expired", "invalid_token", "not_found", "forbidden"];
    expect(Object.keys(REDEEM_ERROR_MESSAGES).sort()).toEqual([...keys].sort());
    const titles = Object.values(REDEEM_ERROR_MESSAGES).map((e) => e.title);
    expect(new Set(titles).size).toBe(keys.length);
    expect(new Set(Object.values(REDEEM_ERROR_MESSAGES).map((e) => e.detail)).size).toBe(keys.length);
  });
});

describe("redemption desk lookup and redeem", () => {
  it("look-up is read-only and returns first name, reward, status, expiry and restrictions", async () => {
    const before = (await db.query<{ n: number }>("select count(*)::int n from reward_redemptions where organization_id = $1", [A.orgId])).rows[0].n;
    const r = await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { code: await codeOf(m.live) }, now: NOW });
    if (!r.ok) throw new Error(r.error);
    expect(r.lookup.reward).toMatchObject({ memberFirstName: "Livia", rewardName: "Grip socks", status: "available", requiresStaffFulfillment: false });
    expect(r.lookup.studioRestriction).toBeNull();
    expect(JSON.stringify(r.lookup)).not.toContain("example.test"); // no contact details
    const after = (await db.query<{ n: number }>("select count(*)::int n from reward_redemptions where organization_id = $1", [A.orgId])).rows[0].n;
    expect(after).toBe(before);
    expect((await db.query<{ status: string }>("select status from issued_rewards where member_id = $1", [m.live])).rows[0].status).toBe("available");
  });

  it("shows studio restrictions by name, even for staff not assigned to that studio", async () => {
    const r = await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { code: "restrict1" }, now: NOW });
    if (!r.ok) throw new Error(r.error);
    expect(r.lookup.studioRestriction).toEqual([{ id: A.locId2, name: "Studio b" }]);
    expect(r.lookup.reward.rewardName).toBe("Studio B tee");
  });

  it("reports redeemed rewards with their status so the desk can refuse them", async () => {
    const r = await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { code: await codeOf(m.socksRedeemed, A.socksRuleId) }, now: NOW });
    if (!r.ok) throw new Error(r.error);
    expect(r.lookup.reward.status).toBe("redeemed");
  });

  it("maps unusable references to the engine's errors", async () => {
    expect(await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { code: "ZZZZZZZZ" }, now: NOW })).toEqual({ ok: false, error: "not_found" });
    expect(await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { token: "abc.def" }, now: NOW })).toEqual({ ok: false, error: "invalid_token" });
    const stale = createRedemptionToken(randomUUID(), A.orgId, addHours(NOW, -2));
    expect(await lookupForDesk(db, frontDesk(A), { organizationId: A.orgId, ref: { token: stale }, now: NOW })).toEqual({ ok: false, error: "token_expired" });
  });

  it("another organization's code and token resolve to not_found", async () => {
    const bCode = (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards where organization_id = $1 limit 1", [B.orgId])).rows[0].redemption_code;
    expect(await lookupForDesk(db, owner(A), { organizationId: A.orgId, ref: { code: bCode }, now: NOW })).toEqual({ ok: false, error: "not_found" });
    const bId = (await db.query<{ id: string }>("select id from issued_rewards where organization_id = $1 limit 1", [B.orgId])).rows[0].id;
    expect(await lookupForDesk(db, owner(A), { organizationId: A.orgId, ref: { token: createRedemptionToken(bId, B.orgId, NOW) }, now: NOW })).toEqual({ ok: false, error: "not_found" });
  });

  it("redeems by QR token once; the second attempt reports already_redeemed", async () => {
    const id = (await db.query<{ id: string }>("select id from issued_rewards where member_id = $1", [m.live])).rows[0].id;
    const token = createRedemptionToken(id, A.orgId, NOW);
    const ok = await redeemReward(db, frontDesk(A), { organizationId: A.orgId, locationId: A.locId, token, now: NOW });
    expect(ok).toMatchObject({ ok: true, rewardName: "Grip socks", fulfillmentTaskId: null, fulfillmentCostCents: 650 });
    expect(await redeemReward(db, frontDesk(A), { organizationId: A.orgId, locationId: A.locId, token, now: NOW })).toEqual({ ok: false, error: "already_redeemed" });
    expect((await db.query<{ method: string }>("select method from reward_redemptions where issued_reward_id = $1", [id])).rows[0].method).toBe("qr");
  });

  it("a studio-restricted reward cannot be redeemed elsewhere, and front desk cannot redeem at a studio that is not theirs", async () => {
    expect(await redeemReward(db, frontDesk(A), { organizationId: A.orgId, locationId: A.locId, code: "RESTRICT1", now: NOW })).toEqual({ ok: false, error: "wrong_location" });
    const rule = (await db.query<{ id: string }>("select id from issued_rewards where member_id = $1", [m.lapsed])).rows[0].id;
    expect(rule).toBeTruthy();
    expect(await redeemReward(db, frontDesk(A), { organizationId: A.orgId, locationId: A.locId2, code: "RESTRICT1", now: NOW })).toEqual({ ok: false, error: "forbidden" });
  });

  it("expired and voided rewards produce their own errors", async () => {
    expect(await redeemReward(db, owner(A), { organizationId: A.orgId, locationId: A.locId, code: await codeOf(m.lapsed), now: NOW })).toEqual({ ok: false, error: "expired" });
    expect(await redeemReward(db, owner(A), { organizationId: A.orgId, locationId: A.locId, code: await codeOf(m.voided), now: NOW })).toEqual({ ok: false, error: "voided" });
  });
});

describe("fulfillment tasks", () => {
  it("an open task is listed with first name, reward and studio, and no contact details", async () => {
    const rows = await withActor(db, frontDesk(A), (tx) => listOpenFulfillmentTasks(tx, { organizationId: A.orgId }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: guestTaskId, memberFirstName: "Ana", reward: "Guest pass", studio: "Studio a", taskType: "grant_guest_pass" });
    expect(rows[0].instructions).toMatch(/Not delivered automatically/);
    expect(JSON.stringify(rows)).not.toContain("example.test");
  });

  it("another organization sees none of it, and cannot complete it", async () => {
    expect(await withActor(db, owner(B), (tx) => listOpenFulfillmentTasks(tx, { organizationId: B.orgId }))).toHaveLength(0);
    await expect(withActor(db, owner(B), (tx) => completeFulfillmentTask(tx, owner(B), { organizationId: B.orgId, taskId: guestTaskId }))).rejects.toMatchObject({ code: "not_found" });
    await expect(withActor(db, owner(B), (tx) => completeFulfillmentTask(tx, owner(B), { organizationId: A.orgId, taskId: guestTaskId }))).rejects.toMatchObject({ code: "not_found" });
    expect((await db.query<{ status: string }>("select status from fulfillment_tasks where id = $1", [guestTaskId])).rows[0].status).toBe("open");
  });

  it("front desk assigned to another studio cannot complete the task", async () => {
    await expect(withActor(db, frontDesk(A), (tx) => completeFulfillmentTask(tx, frontDesk(A), { organizationId: A.orgId, taskId: guestTaskId, locationIds: [A.locId2] })))
      .rejects.toMatchObject({ code: "not_found" });
  });

  it("front desk marks it done: status, completed_by/at set and audited; a second attempt is refused", async () => {
    await withActor(db, frontDesk(A), (tx) => completeFulfillmentTask(tx, frontDesk(A), { organizationId: A.orgId, taskId: guestTaskId, locationIds: [A.locId], now: NOW }));
    const t = (await db.query<{ status: string; completed_by: string; completed_at: Date }>("select status, completed_by, completed_at from fulfillment_tasks where id = $1", [guestTaskId])).rows[0];
    expect(t.status).toBe("done");
    expect(t.completed_by).toBe(A.users.frontDeskA);
    expect(t.completed_at.toISOString()).toBe(NOW.toISOString());
    expect(await audits(A.orgId, "fulfillment.completed")).toMatchObject([{ actor_user_id: A.users.frontDeskA, entity_id: guestTaskId }]);
    await expect(withActor(db, frontDesk(A), (tx) => completeFulfillmentTask(tx, frontDesk(A), { organizationId: A.orgId, taskId: guestTaskId }))).rejects.toMatchObject({ code: "already_done" });
    expect(await withActor(db, frontDesk(A), (tx) => listOpenFulfillmentTasks(tx, { organizationId: A.orgId }))).toHaveLength(0);
  });

  it("rejects a malformed id", async () => {
    await expect(withActor(db, frontDesk(A), (tx) => completeFulfillmentTask(tx, frontDesk(A), { organizationId: A.orgId, taskId: "x'; drop table" }))).rejects.toBeInstanceOf(AdminError);
  });
});

describe("recent redemptions and issued-rewards list", () => {
  it("lists recent redemptions newest first with studio and staff, scoped to the organization", async () => {
    const rows = await withActor(db, owner(A), (tx) => listRecentRedemptions(tx, { organizationId: A.orgId, limit: 10 }));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows[0].redeemedAt >= rows[rows.length - 1].redeemedAt).toBe(true);
    expect(rows.some((r) => r.reward === "Guest pass" && r.memberFirstName === "Ana" && r.studio === "Studio a")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("B-ONLY");
    expect(await withActor(db, owner(B), (tx) => listRecentRedemptions(tx, { organizationId: B.orgId }))).toHaveLength(0);
    expect(await withActor(db, owner(A), (tx) => listRecentRedemptions(tx, { organizationId: A.orgId, locationIds: [A.locId2] }))).toHaveLength(0);
  });

  it("filters by status; an unexpired-flag lapsed reward counts as expired, not available", async () => {
    const q = (status?: "available" | "redeemed" | "expired" | "voided") =>
      withActor(db, owner(A), (tx) => listIssuedRewards(tx, { organizationId: A.orgId, status, now: NOW }));
    const all = await q();
    expect(all.total).toBe(6); // Ana x2, Lapsed, Voided, Livia, Rita
    expect((await q("redeemed")).total).toBe(3); // Ana's two + Livia's (redeemed by QR above)
    const expired = await q("expired");
    expect(expired.rows.map((r) => r.memberFirstName)).toEqual(["Lapsed"]);
    expect((await q("voided")).rows.map((r) => r.memberFirstName)).toEqual(["Voided"]);
    const avail = await q("available");
    expect(avail.rows.map((r) => r.memberFirstName)).toEqual(["Rita"]);
    expect(all.total).toBe((await q("redeemed")).total + expired.total + (await q("voided")).total + avail.total);
  });

  it("paginates and never exposes redemption codes", async () => {
    const p1 = await withActor(db, owner(A), (tx) => listIssuedRewards(tx, { organizationId: A.orgId, pageSize: 3, page: 1, now: NOW }));
    const p2 = await withActor(db, owner(A), (tx) => listIssuedRewards(tx, { organizationId: A.orgId, pageSize: 3, page: 2, now: NOW }));
    const p9 = await withActor(db, owner(A), (tx) => listIssuedRewards(tx, { organizationId: A.orgId, pageSize: 3, page: 99, now: NOW }));
    expect([p1.rows.length, p2.rows.length, p1.pages]).toEqual([3, 3, 2]);
    expect(p9.page).toBe(2); // clamped to the last page
    expect(new Set([...p1.rows, ...p2.rows].map((r) => r.id)).size).toBe(6);
    expect(p9.rows.map((r) => r.id)).toEqual(p2.rows.map((r) => r.id));
    expect(JSON.stringify(p1)).not.toMatch(/redemption_?code/i);
    const codes = (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards")).rows.map((r) => r.redemption_code);
    for (const c of codes) expect(JSON.stringify([p1, p2, p9])).not.toContain(c);
  });

  it("another organization's list contains only its own rewards", async () => {
    const b = await withActor(db, owner(B), (tx) => listIssuedRewards(tx, { organizationId: B.orgId, now: NOW }));
    expect(b.total).toBe(2);
    expect(b.rows.map((r) => r.memberFirstName)).toEqual(["Bella", "Bella"]);
    expect(await withActor(db, owner(B), (tx) => listIssuedRewards(tx, { organizationId: A.orgId, now: NOW }))).toMatchObject({ total: 0 }); // RLS
  });
});

// ---------------------------------------------------------------------------
describe("form parsing", () => {
  const rule = { name: "Tote", rewardType: "merchandise", milestoneStamps: "8", fulfillmentCost: "6.50", retailValue: "18", expirationDays: "", inventory: "", requiresStaffFulfillment: "on", isActive: "on" };
  it("converts dollars to integer cents and blanks to null-ish", () => {
    const v = rewardRuleSchema.parse(rule);
    expect(v).toMatchObject({ fulfillmentCostCents: 650, retailValueCents: 1800, milestoneStamps: 8, requiresStaffFulfillment: true, isActive: true, repeatEachCycle: false, locationIds: [] });
    expect(v.expirationDays).toBeUndefined();
    expect(v.inventory).toBeUndefined();
    expect(rewardRuleSchema.parse({ ...rule, fulfillmentCost: "0.29", retailValue: "1234.56" })).toMatchObject({ fulfillmentCostCents: 29, retailValueCents: 123456 });
  });
  it("rejects bad money, milestones and types with field messages", () => {
    const bad = rewardRuleSchema.safeParse({ ...rule, fulfillmentCost: "-5", retailValue: "1.234", milestoneStamps: "0", rewardType: "gold" });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(Object.keys(fieldErrors(bad.error)).sort()).toEqual(["fulfillmentCost", "milestoneStamps", "retailValue", "rewardType"]);
  });
  it("formDataToObject keeps repeated keys as arrays", () => {
    const fd = new FormData();
    fd.append("locationIds", A.locId); fd.append("locationIds", A.locId2); fd.append("name", "x");
    expect(formDataToObject(fd)).toEqual({ locationIds: [A.locId, A.locId2], name: "x" });
  });
  it("historical credit REQUIRES a cutoff date", () => {
    const base = { name: "Card", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2" };
    expect(programSchema.safeParse({ ...base, historicalCreditEnabled: "on" }).success).toBe(false);
    expect(programSchema.safeParse({ ...base, historicalCreditEnabled: "on", historicalCreditCutoff: "2026-01-01" }).success).toBe(true);
    expect(programSchema.safeParse({ ...base }).success).toBe(true);
    expect(programSchema.safeParse({ ...base, cycleLength: "101" }).success).toBe(false);
    expect(programSchema.safeParse({ ...base, cycleLength: "0" }).success).toBe(false);
    expect(programSchema.safeParse({ ...base, cycleLength: "10.5" }).success).toBe(false);
  });
  it("promotion terms are required and the multiplier floor is 2", () => {
    const base = { name: "Double", startsAt: "2026-03-12T09:00", endsAt: "2026-03-20T09:00", multiplier: "2", minAction: "reservation_after_start", terms: "Book after the start; stamps awarded on attendance." };
    expect(promotionSchema.safeParse(base).success).toBe(true);
    expect(promotionSchema.safeParse({ ...base, terms: "" }).success).toBe(false);
    expect(promotionSchema.safeParse({ ...base, terms: "too short" }).success).toBe(false);
    expect(promotionSchema.safeParse({ ...base, multiplier: "1" }).success).toBe(false);
    expect(promotionSchema.safeParse({ ...base, minAction: "whenever" }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("reward rule editing", () => {
  const valid = (over: Record<string, string> = {}): RewardRuleInput =>
    rewardRuleSchema.parse({ name: "Grip socks", rewardType: "grip_socks", milestoneStamps: "5", repeatEachCycle: "on", fulfillmentCost: "7.00", retailValue: "18", expirationDays: "60", inventory: "40", isActive: "on", ...over });

  it("updates the rule and writes an audit record naming only changed fields", async () => {
    const r = await withActor(db, owner(A), (tx) => updateRewardRule(tx, owner(A), { organizationId: A.orgId, ruleId: A.socksRuleId, values: valid({ description: "Pick up at the desk" }) }));
    expect(r.changed).toEqual(expect.arrayContaining(["fulfillment_cost_cents", "expiration_days", "inventory_remaining", "description"]));
    const row = (await db.query<{ fulfillment_cost_cents: number; retail_value_cents: number; expiration_days: number; inventory_remaining: number }>("select * from reward_rules where id = $1", [A.socksRuleId])).rows[0];
    expect(row).toMatchObject({ fulfillment_cost_cents: 700, retail_value_cents: 1800, expiration_days: 60, inventory_remaining: 40 });
    const a = (await audits(A.orgId, "loyalty.reward_rule_updated")).at(-1)!;
    expect(a.actor_user_id).toBe(A.users.owner);
    expect(a.metadata.changed).toMatchObject({ fulfillment_cost_cents: { from: 650, to: 700 } });
    expect(JSON.stringify(a.metadata)).not.toContain("Pick up at the desk"); // free text is not copied into the audit trail
    expect(a.metadata.description_changed).toBe(true);
  });

  it("editing cost never rewrites already-issued rewards (their cost is snapshotted)", async () => {
    const snap = (await db.query<{ fulfillment_cost_cents: number }>("select fulfillment_cost_cents from issued_rewards where member_id = $1 and reward_rule_id = $2", [m.live, A.socksRuleId])).rows[0];
    expect(snap.fulfillment_cost_cents).toBe(650);
  });

  it("rejects a milestone beyond the card length", async () => {
    await expect(withActor(db, owner(A), (tx) => updateRewardRule(tx, owner(A), { organizationId: A.orgId, ruleId: A.socksRuleId, values: valid({ milestoneStamps: "11" }) })))
      .rejects.toMatchObject({ code: "milestone_exceeds_cycle" });
  });

  it("rejects studios from another organization and rules from another organization", async () => {
    await expect(withActor(db, owner(A), (tx) => updateRewardRule(tx, owner(A), { organizationId: A.orgId, ruleId: A.socksRuleId, values: { ...valid(), locationIds: [B.locId] } })))
      .rejects.toMatchObject({ code: "unknown_reference" });
    await expect(withActor(db, owner(B), (tx) => updateRewardRule(tx, owner(B), { organizationId: B.orgId, ruleId: A.socksRuleId, values: valid() })))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(withActor(db, owner(B), (tx) => updateRewardRule(tx, owner(B), { organizationId: A.orgId, ruleId: A.socksRuleId, values: valid() }))).rejects.toThrow();
    expect((await db.query<{ fulfillment_cost_cents: number }>("select fulfillment_cost_cents from reward_rules where id = $1", [A.socksRuleId])).rows[0].fulfillment_cost_cents).toBe(700);
  });

  it("front desk and studio managers cannot edit reward rules (database role gating)", async () => {
    for (const who of [frontDesk(A), manager(A)])
      await expect(withActor(db, who, (tx) => updateRewardRule(tx, who, { organizationId: A.orgId, ruleId: A.socksRuleId, values: valid({ fulfillmentCost: "99" }) }))).rejects.toThrow();
    expect((await db.query<{ fulfillment_cost_cents: number }>("select fulfillment_cost_cents from reward_rules where id = $1", [A.socksRuleId])).rows[0].fulfillment_cost_cents).toBe(700);
  });

  it("creates a rule, restricted to a studio, and lists cost and retail separately", async () => {
    const created = await withActor(db, owner(A), (tx) => createRewardRule(tx, owner(A), { organizationId: A.orgId, values: { ...valid({ name: "Water bottle", rewardType: "merchandise", milestoneStamps: "7" }), locationIds: [A.locId] } }));
    const list = await withActor(db, owner(A), (tx) => listRewardRules(tx, A.orgId));
    const r = list.find((x) => x.id === created.id)!;
    expect(r).toMatchObject({ name: "Water bottle", fulfillmentCostCents: 700, retailValueCents: 1800, applicableLocationIds: [A.locId], issuedCount: 0 });
    expect(list.every((x) => x.name !== "B-ONLY-REWARD")).toBe(true);
    expect((await audits(A.orgId, "loyalty.reward_rule_created")).at(-1)?.entity_id).toBe(created.id);
  });
});

// ---------------------------------------------------------------------------
describe("program settings", () => {
  const input = (over: Record<string, string> = {}) =>
    programSchema.parse({ name: "Test Card", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", ...over });
  const u = (o: TestOrg, v: ReturnType<typeof input>, now = NOW) => updateProgram(db, owner(o), { organizationId: o.orgId, values: v, now });

  it("a change that does not affect eligibility does not re-queue evaluations", async () => {
    const r = await u(A, input({ name: "Renamed Card" }));
    expect(r).toEqual({ changed: ["name"], requeued: null });
    expect((await audits(A.orgId, "loyalty.program_updated")).at(-1)?.metadata).toMatchObject({ reevaluation_requested: false });
  });

  it("rejects: card shorter than a reward milestone, cutoff in the future, other org's class types and studios", async () => {
    await expect(u(A, input({ cycleLength: "9" }))).rejects.toMatchObject({ code: "cycle_below_milestone" });
    await expect(u(A, input({ historicalCreditEnabled: "on", historicalCreditCutoff: "2026-12-31" }))).rejects.toMatchObject({ code: "cutoff_in_future" });
    const otherType = await makeClassType(db, B.orgId);
    await expect(u(A, programSchema.parse({ name: "x1", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", classTypeIds: otherType }))).rejects.toMatchObject({ code: "unknown_reference" });
    await expect(u(A, programSchema.parse({ name: "x1", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", locationIds: B.locId }))).rejects.toMatchObject({ code: "unknown_reference" });
  });

  it("only owners/administrators can change the program (managers and front desk are refused by the database)", async () => {
    for (const who of [manager(A), frontDesk(A)])
      await expect(updateProgram(db, who, { organizationId: A.orgId, values: input({ name: "Hijacked" }), now: NOW })).rejects.toThrow();
    expect((await db.query<{ name: string }>("select name from loyalty_programs where id = $1", [A.programId])).rows[0].name).toBe("Renamed Card");
  });

  it("another organization's administrator cannot change this program", async () => {
    await expect(updateProgram(db, owner(B), { organizationId: A.orgId, values: input({ name: "Hijacked" }), now: NOW })).rejects.toThrow();
    expect((await db.query<{ name: string }>("select name from loyalty_programs where id = $1", [A.programId])).rows[0].name).toBe("Renamed Card");
  });

  it("changing eligibility re-queues previously ineligible evaluations (and only this organization's)", async () => {
    // A's earlier loyalty batch recorded nothing as ineligible; seed one evaluation per org.
    const insertEval = async (o: TestOrg) => {
      const mem = await makeMember(db, o.orgId);
      const acct = await enrolled(db, o.orgId, mem);
      expect(acct.created).toBe(true);
      const cls = await makeClass(db, o.orgId, o.locId);
      const { attendanceId } = await attend(db, { orgId: o.orgId, classId: cls, memberId: mem, locId: o.locId, status: "no_show" });
      await db.query("insert into loyalty_event_evaluations (organization_id, attendance_event_id, outcome, reasons, event_version) values ($1,$2,'ineligible','{not_checked_in}', now())", [o.orgId, attendanceId]);
    };
    await insertEval(A);
    await insertEval(B);
    const count = async (o: TestOrg) => (await db.query<{ n: number }>("select count(*)::int n from loyalty_event_evaluations where organization_id = $1 and outcome = 'ineligible'", [o.orgId])).rows[0].n;
    const [a0, b0] = [await count(A), await count(B)];
    const r = await u(A, input({ name: "Renamed Card", membershipTypes: ["unlimited", "class_pack"] as unknown as string }));
    expect(r.changed).toEqual(["eligibility"]);
    expect(r.requeued).toBe(a0);
    expect(await count(A)).toBe(0);
    expect(await count(B)).toBe(b0);
    const stored = (await db.query<{ eligibility: { membership_types: string[] } }>("select eligibility from loyalty_programs where id = $1", [A.programId])).rows[0].eligibility;
    expect(stored.membership_types).toEqual(["class_pack", "unlimited"]);
    expect((await audits(A.orgId, "loyalty.reevaluation_queued")).at(-1)).toMatchObject({ actor_user_id: A.users.owner, metadata: { events: a0 } });
    await u(A, input({ name: "Renamed Card" })); // restore: no restrictions
  });

  it("historical credit: enabling it with a cutoff is audited as an administrator-approved retroactive award and makes pre-enrolment classes eligible after re-queue", async () => {
    const C = await makeOrg(db);
    const mem = await makeMember(db, C.orgId);
    await enrolled(db, C.orgId, mem, addHours(NOW, -24 * 10));
    const old = addHours(NOW, -24 * 30);
    const cls = await makeClass(db, C.orgId, C.locId, { startsAt: old });
    const { attendanceId } = await attend(db, { orgId: C.orgId, classId: cls, memberId: mem, locId: C.locId, occurredAt: old, bookedAt: addHours(old, -48) });
    expect(await processPendingAttendance(db, { organizationId: C.orgId, now: NOW })).toMatchObject({ scanned: 1, ineligible: 1, awarded: 0 });
    const lifetime = async () => (await db.query<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id = $1", [mem])).rows[0].n;
    expect(await lifetime()).toBe(0);

    const r = await updateProgram(db, owner(C), { organizationId: C.orgId, now: NOW,
      values: programSchema.parse({ name: "Test Card", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", historicalCreditEnabled: "on", historicalCreditCutoff: "2026-01-01" }) });
    expect(r.changed).toEqual(expect.arrayContaining(["historical_credit_enabled", "historical_credit_cutoff"]));
    expect(r.requeued).toBe(1);
    expect((await audits(C.orgId, "loyalty.program_updated")).at(-1)?.metadata).toMatchObject({ retroactive_award_approved_by_administrator: true, reevaluation_requested: true });

    expect(await processPendingAttendance(db, { organizationId: C.orgId, now: NOW })).toMatchObject({ awarded: 1 });
    expect(await lifetime()).toBe(1);
    expect(attendanceId).toBeTruthy();

    // switching it back off clears the cutoff
    await updateProgram(db, owner(C), { organizationId: C.orgId, now: NOW, values: programSchema.parse({ name: "Test Card", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2" }) });
    expect((await db.query<{ historical_credit_enabled: boolean; c: string | null }>("select historical_credit_enabled, historical_credit_cutoff::text c from loyalty_programs where id = $1", [C.programId])).rows[0]).toEqual({ historical_credit_enabled: false, c: null });
  });
});

// ---------------------------------------------------------------------------
describe("promotions", () => {
  const promo = (over: Record<string, string | string[]> = {}) =>
    promotionSchema.parse({ name: "Double stamps week", startsAt: "2026-03-10T08:00", endsAt: "2026-03-20T20:00", multiplier: "2", minAction: "reservation_after_start", terms: "Double stamps for classes you book during the promotion and attend.", ...over });
  const create = (o: TestOrg, v: ReturnType<typeof promo>, now = NOW) => withActor(db, owner(o), (tx) => createPromotion(tx, owner(o), { organizationId: o.orgId, values: v, now }));
  let promoId: string;

  it("creates an active promotion with published terms, a selector and caps; wall times are read in the organization's zone", async () => {
    const type = await makeClassType(db, A.orgId);
    const r = await create(A, promo({ classTypeIds: type, locationIds: [A.locId], maxBonusPerMember: "10", maxBonusTotal: "500" }));
    promoId = r.id;
    const row = (await db.query<{ status: string; starts_at: Date; ends_at: Date; class_selector: unknown; terms: string; max_bonus_stamps_per_member: number; max_bonus_stamps_total: number }>("select * from promotions where id = $1", [promoId])).rows[0];
    expect(row.status).toBe("active");
    expect(row.starts_at.toISOString()).toBe("2026-03-10T13:00:00.000Z"); // 08:00 CDT (UTC-5)
    expect(row.class_selector).toEqual({ class_type_ids: [type], location_ids: [A.locId] });
    expect(row.terms).toMatch(/Double stamps/);
    expect([row.max_bonus_stamps_per_member, row.max_bonus_stamps_total]).toEqual([10, 500]);
    expect((await audits(A.orgId, "promotion.created")).at(-1)).toMatchObject({ actor_user_id: A.users.owner, entity_id: promoId, metadata: { multiplier: 2, max_bonus_total: 500 } });
  });

  it("enforces the program ceiling, a valid window, and own-organization selectors", async () => {
    await expect(create(A, promo({ multiplier: "3" }))).rejects.toMatchObject({ code: "multiplier_above_program_max" });
    await expect(create(A, promo({ endsAt: "2026-03-10T08:00" }))).rejects.toMatchObject({ code: "bad_window" });
    await expect(create(A, promo({ startsAt: "2026-03-01T08:00", endsAt: "2026-03-05T08:00" }))).rejects.toMatchObject({ code: "bad_window" });
    await expect(create(A, promo({ startsAt: "2026-03-10T08:00", endsAt: "2028-03-10T08:00" }))).rejects.toMatchObject({ code: "bad_window" });
    await expect(create(A, promo({ locationIds: [B.locId] }))).rejects.toMatchObject({ code: "unknown_reference" });
  });

  it("front desk and studio managers cannot create promotions (database role gating)", async () => {
    for (const who of [frontDesk(A), manager(A)])
      await expect(withActor(db, who, (tx) => createPromotion(tx, who, { organizationId: A.orgId, values: promo(), now: NOW }))).rejects.toThrow();
  });

  it("a lowered program ceiling cannot strand an active promotion above it", async () => {
    const hi = await makeOrg(db, { maxMultiplier: 3 });
    await create(hi, promo({ multiplier: "3" }));
    await expect(updateProgram(db, owner(hi), { organizationId: hi.orgId, now: NOW, values: programSchema.parse({ name: "Test Card", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2" }) }))
      .rejects.toMatchObject({ code: "multiplier_below_promotion" });
  });

  it("ending stops NEW enrolments only: existing enrolments still earn their bonus", async () => {
    const O = await makeOrg(db, { maxMultiplier: 2 });
    const mem = await makeMember(db, O.orgId);
    await enrolled(db, O.orgId, mem);
    const p = await create(O, promo({ startsAt: "2026-03-05T08:00", endsAt: "2026-03-20T20:00", minAction: "any_booking" }));
    // A reservation made while the promotion is active is enrolled...
    const cls1 = await makeClass(db, O.orgId, O.locId, { startsAt: addHours(NOW, -20) });
    const { attendanceId: att1, reservationId: res1 } = await attend(db, { orgId: O.orgId, classId: cls1, memberId: mem, locId: O.locId, occurredAt: addHours(NOW, -20), bookedAt: addHours(NOW, -30) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: O.orgId, reservationId: res1, now: addHours(NOW, -21) }))).toBe(1);

    const ended = await withActor(db, owner(O), (tx) => endPromotion(tx, owner(O), { organizationId: O.orgId, promotionId: p.id, now: NOW }));
    expect(ended).toEqual({ status: "ended" });

    // ...a reservation after the end is NOT enrolled...
    const cls2 = await makeClass(db, O.orgId, O.locId, { startsAt: addHours(NOW, 10) });
    const res2 = await book(db, { orgId: O.orgId, classId: cls2, memberId: mem, locId: O.locId, bookedAt: addHours(NOW, 1) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: O.orgId, reservationId: res2, now: addHours(NOW, 1) }))).toBe(0);

    // ...and the already-enrolled reservation still earns the bonus.
    const out = await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: O.orgId, attendanceEventId: att1, now: NOW }));
    expect(out).toMatchObject({ status: "awarded", stamps: 1, bonusStamps: 1, lifetime: 2 });

    const list = await withActor(db, owner(O), (tx) => listPromotions(tx, { organizationId: O.orgId, now: NOW }));
    expect(list[0]).toMatchObject({ id: p.id, status: "ended", phase: "ended", enrollments: 1, enrolledMembers: 1, bonusStampsIssued: 1 });
    expect(list[0].endedAt).not.toBeNull();
    expect((await audits(O.orgId, "promotion.ended")).at(-1)).toMatchObject({ entity_id: p.id, metadata: { status: "ended", existing_enrollments: 1 } });
    await expect(withActor(db, owner(O), (tx) => endPromotion(tx, owner(O), { organizationId: O.orgId, promotionId: p.id, now: NOW }))).rejects.toMatchObject({ code: "not_active" });
  });

  it("a promotion that has not started is recorded as canceled", async () => {
    const r = await create(A, promo({ name: "Future promo", startsAt: "2026-04-01T08:00", endsAt: "2026-04-08T08:00" }));
    expect(await withActor(db, owner(A), (tx) => endPromotion(tx, owner(A), { organizationId: A.orgId, promotionId: r.id, now: NOW }))).toEqual({ status: "canceled" });
  });

  it("another organization cannot end it", async () => {
    await expect(withActor(db, owner(B), (tx) => endPromotion(tx, owner(B), { organizationId: B.orgId, promotionId: promoId, now: NOW }))).rejects.toMatchObject({ code: "not_found" });
    await expect(withActor(db, owner(B), (tx) => endPromotion(tx, owner(B), { organizationId: A.orgId, promotionId: promoId, now: NOW }))).rejects.toMatchObject({ code: "not_found" });
    expect((await db.query<{ status: string }>("select status from promotions where id = $1", [promoId])).rows[0].status).toBe("active");
    await expect(withActor(db, frontDesk(A), (tx) => endPromotion(tx, frontDesk(A), { organizationId: A.orgId, promotionId: promoId, now: NOW }))).rejects.toThrow();
  });

  it("derives a readable phase", () => {
    const p = { startsAt: new Date("2026-03-10T00:00:00Z"), endsAt: new Date("2026-03-20T00:00:00Z") };
    expect(promotionPhase({ status: "active", ...p }, new Date("2026-03-01T00:00:00Z"))).toBe("scheduled");
    expect(promotionPhase({ status: "active", ...p }, new Date("2026-03-11T00:00:00Z"))).toBe("running");
    expect(promotionPhase({ status: "active", ...p }, new Date("2026-03-21T00:00:00Z"))).toBe("window_closed");
    expect(promotionPhase({ status: "ended", ...p }, new Date("2026-03-11T00:00:00Z"))).toBe("ended");
  });
});

// ---------------------------------------------------------------------------
describe("loyalty overview", () => {
  const later = addHours(NOW, 1); // a redemption stamped exactly NOW sits on the half-open boundary
  const range = { from: addHours(NOW, -24 * 28), to: later };
  const load = (o: TestOrg) => withActor(db, owner(o), (tx) => loyaltyOverview(tx, { organizationId: o.orgId, ...range, now: later, tz: "America/Chicago" }));

  it("zero-fills weekly buckets so quiet weeks still appear", () => {
    const w = weekStarts(new Date("2026-02-11T16:00:00Z"), new Date("2026-03-11T16:00:00Z"), "America/Chicago");
    expect(w[0]).toBe("2026-02-09");
    expect(w.at(-1)).toBe("2026-03-09");
    expect(w).toHaveLength(5);
  });

  it("reports program, accounts, stamps, funnel and liability from the database", async () => {
    const o = await load(A);
    expect(o.program).toMatchObject({ cycleLength: 10, stampsPerClass: 1 });
    expect(o.accounts).toMatchObject({ total: 6, active: 6 });
    expect(o.stampsWeekly.reduce((s, w) => s + w.earned, 0)).toBe(o.stampTotals.earned);
    expect(o.stampTotals.earned).toBe(25); // 10 + 5 + 5 + 5
    expect(o.stampsWeekly.length).toBeGreaterThanOrEqual(4);
    // funnel: issued_at was set 30 h ago for the earned rewards, 20 h ago for the restricted one
    expect(o.funnel).toMatchObject({ issued: 6, redeemed: 3, expired: 1, voided: 1, available: 1 });
    // cost and retail value are separate: socks 650/1800 x2 (Ana, Livia) and a guest pass 1500/1500
    expect(o.redeemedInRange).toEqual({ count: 3, fulfillmentCostCents: 650 + 1500 + 650, retailValueCents: 1800 + 1500 + 1800 });
  });

  it("liability counts only unredeemed, unexpired rewards, at fulfillment cost, with retail reported separately", async () => {
    const o = await load(A);
    expect(o.liability).toEqual({ outstandingCount: 1, costCents: 900, retailCents: 3000 });
  });

  it("lists rules with cost vs retail and issued/redeemed counts", async () => {
    const o = await load(A);
    const socks = o.rules.find((r) => r.id === A.socksRuleId)!;
    expect(socks).toMatchObject({ fulfillmentCostCents: 700, retailValueCents: 1800 });
    expect(socks.issuedCount).toBe(4);
    expect(socks.redeemedCount).toBe(2);
  });

  it("shows staff adjustments with first names, and promotions with enrolment counts", async () => {
    const acct = (await db.query<{ id: string }>("select id from loyalty_accounts where member_id = $1", [m.live])).rows[0].id;
    await db.transaction((tx) => postAdjustment(tx, { organizationId: A.orgId, accountId: acct, stampsDelta: 2, reason: "Goodwill for a cancelled class", staffUserId: A.users.owner, now: NOW }));
    const o = await load(A);
    expect(o.adjustments[0]).toMatchObject({ memberFirstName: "Livia", delta: 2, reason: "Goodwill for a cancelled class" });
    expect(o.promotions.length).toBeGreaterThan(0);
    expect(o.promotions.every((p) => typeof p.enrollments === "number" && typeof p.bonusStampsIssued === "number")).toBe(true);
    expect(JSON.stringify(o)).not.toContain("example.test");
  });

  it("organization B's overview is its own and contains nothing of A's", async () => {
    const b = await load(B);
    expect(b.accounts.total).toBe(2); // Bella + the member enrolled by the eligibility test
    expect(b.stampTotals.earned).toBe(10);
    expect(b.funnel.issued).toBe(2);
    expect(b.rules.map((r) => r.name)).toContain("B-ONLY-REWARD");
    const a = await load(A);
    expect(JSON.stringify(a)).not.toContain("B-ONLY");
    expect(b.promotions).toHaveLength(0);
    expect(JSON.stringify(b)).not.toContain("Double stamps week");
  });
});

// ---------------------------------------------------------------------------
describe("revenue summary", () => {
  let R: TestOrg;
  let campaignNoHoldout: string;
  let campaignHoldout: string;

  beforeAll(async () => {
    R = await makeOrg(db);
    const buy = (id: string, kind: string, cents: number, refunded = 0, locId = R.locId, at = addHours(NOW, -5)) =>
      db.query("insert into purchase_records (organization_id, source, external_id, purchased_at, kind, amount_cents, refunded_cents, location_id) values ($1,'t',$2,$3,$4,$5,$6,$7)",
        [R.orgId, id, at.toISOString(), kind, cents, refunded, locId]);
    await buy("d1", "drop_in", 3000);
    await buy("d2", "drop_in", 3000, 3000); // fully refunded
    await buy("c1", "class_pack", 25000);
    await buy("i1", "intro_offer", 4900, 0, R.locId2);
    await buy("m1", "membership", 18000);
    await buy("r1", "retail", 2000);
    await buy("old", "drop_in", 9999, 0, R.locId, addHours(NOW, -24 * 60)); // outside the range

    // Attendance paid with a class pack (2), unlimited (3), drop-in (1)
    const mem = await makeMember(db, R.orgId);
    for (const [payment, n] of [["class_pack", 2], ["unlimited", 3], ["drop_in", 1]] as const)
      for (let i = 0; i < n; i++) {
        const cls = await makeClass(db, R.orgId, R.locId, { startsAt: addHours(NOW, -40 - i - n * 3) });
        await attend(db, { orgId: R.orgId, classId: cls, memberId: mem, locId: R.locId, payment, occurredAt: addHours(NOW, -40 - i - n * 3) });
      }
    // An UNVERIFIED check-in and a no-show must never be counted.
    const cls = await makeClass(db, R.orgId, R.locId, { startsAt: addHours(NOW, -50) });
    await attend(db, { orgId: R.orgId, classId: cls, memberId: mem, locId: R.locId, payment: "class_pack", verified: false, occurredAt: addHours(NOW, -50) });
    await attend(db, { orgId: R.orgId, classId: await makeClass(db, R.orgId, R.locId, { startsAt: addHours(NOW, -52) }), memberId: mem, locId: R.locId, payment: "class_pack", status: "no_show", occurredAt: addHours(NOW, -52) });

    // Reward redemption (cost 650, retail 1800) and message costs.
    await enrolled(db, R.orgId, mem);
    for (const id of await attendMany(db, { orgId: R.orgId, memberId: mem, locId: R.locId, count: 5, startHoursAgo: 120 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: R.orgId, attendanceEventId: id, now: NOW }));
    const red = await redeemReward(db, owner(R), { organizationId: R.orgId, locationId: R.locId, code: (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards where member_id = $1", [mem])).rows[0].redemption_code, now: addHours(NOW, -1) });
    expect(red.ok).toBe(true);

    const target = await makeClass(db, R.orgId, R.locId, { startsAt: addHours(NOW, 20), capacity: 40 });
    campaignNoHoldout = await db.transaction((tx) => createCampaign(tx, { organizationId: R.orgId, name: "No holdout", objective: "quiet_class", targetClassId: target, status: "completed", holdoutPct: 0 }));
    campaignHoldout = await db.transaction((tx) => createCampaign(tx, { organizationId: R.orgId, name: "With holdout", objective: "quiet_class", targetClassId: target, status: "completed", holdoutPct: 50 }));
    for (const [campaignId, arms] of [[campaignNoHoldout, ["treatment", "treatment"]], [campaignHoldout, ["treatment", "holdout"]]] as const) {
      for (const arm of arms) {
        const mm = await makeMember(db, R.orgId);
        let nid: string | null = null;
        if (arm === "treatment") {
          nid = randomUUID();
          await db.query(`insert into notifications (id, organization_id, member_id, campaign_id, channel, kind, status, idempotency_key, sent_at, scheduled_for, cost_cents)
                          values ($1,$2,$3,$4,'sms','promotional','sent',$5,$6,$6,2)`, [nid, R.orgId, mm, campaignId, randomUUID(), addHours(NOW, -6).toISOString()]);
        }
        await db.query("insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,$4,'t')", [R.orgId, campaignId, mm, arm]);
        await db.query("insert into campaign_recipients (organization_id, campaign_id, member_id, target_class_id, status, notification_id) values ($1,$2,$3,$4,$5,$6)",
          [R.orgId, campaignId, mm, target, arm === "treatment" ? "sent" : "holdout", nid]);
        await book(db, { orgId: R.orgId, classId: target, memberId: mm, locId: R.locId, bookedAt: addHours(NOW, -1) });
        await db.query("insert into purchase_records (organization_id, source, external_id, member_id, location_id, purchased_at, kind, amount_cents) values ($1,'t',$2,$3,$4,$5,'drop_in',3000)",
          [R.orgId, `camp-${randomUUID()}`, mm, R.locId, addHours(NOW, -2).toISOString()]);
      }
    }
    await reconcileCampaignAttribution(db, { organizationId: R.orgId, now: NOW });
  });

  const f = (over: Partial<Parameters<typeof revenueSummary>[1]> = {}) => ({ organizationId: R.orgId, from: addHours(NOW, -24 * 28), to: NOW, now: NOW, ...over });
  const run = <T,>(fn: (tx: Parameters<Parameters<typeof withActor>[2]>[0]) => Promise<T>, o: TestOrg = R) => withActor(db, owner(o), fn);

  it("reports recorded sales net of refunds by kind, and ignores purchases outside the range", async () => {
    const s = await run((tx) => revenueSummary(tx, f()));
    expect(s.paidDropIns).toMatchObject({ count: expect.any(Number), grossCents: expect.any(Number) });
    const campaignDrops = 4 * 3000;
    expect(s.paidDropIns.netCents).toBe(3000 + campaignDrops); // d1 + 4 campaign purchases; d2 fully refunded; "old" excluded
    expect(s.paidDropIns.refundedCents).toBe(3000);
    expect(s.newClassPacks.netCents).toBe(25000);
    expect(s.introOffers.netCents).toBe(4900);
    expect(s.memberships.netCents).toBe(18000);
    expect(s.otherPurchases.netCents).toBe(2000);
    expect(s.totalNetCents).toBe(3000 + campaignDrops + 25000 + 4900 + 18000 + 2000);
  });

  it("counts (never prices) attended classes paid with a class pack or unlimited; unverified and no-shows are excluded", async () => {
    const s = await run((tx) => revenueSummary(tx, f()));
    // 2 class-pack + 3 unlimited + 1 drop-in set up directly; plus the 5 classes attended for rewards (default payment: unlimited)
    expect(s.attendance.classPack).toBe(2);
    expect(s.attendance.dropIn).toBe(1);
    expect(s.attendance.unlimited).toBe(3 + 5);
    expect(s.attendance.total).toBe(2 + 1 + 8);
    expect(s).not.toHaveProperty("classPackRevenueCents");
  });

  it("keeps reward fulfillment cost and retail value apart, and reports message cost", async () => {
    const s = await run((tx) => revenueSummary(tx, f()));
    expect(s.rewards).toEqual({ redeemedCount: 1, fulfillmentCostCents: 650, retailValueCents: 1800 });
    expect(s.communication).toEqual({ costCents: 6, sent: 3 }); // 3 treated members x 2 cents
  });

  it("studio filter limits studio-aware figures; membership filter limits purchases to that kind", async () => {
    const s2 = await run((tx) => revenueSummary(tx, f({ studios: [R.locId2] })));
    expect(s2.totalNetCents).toBe(4900);
    expect(s2.attendance.total).toBe(0);
    expect(s2.rewards.redeemedCount).toBe(0);
    const packs = await run((tx) => revenueSummary(tx, f({ membership: "class_pack" })));
    expect(packs.totalNetCents).toBe(25000);
    const unlimited = await run((tx) => revenueSummary(tx, f({ membership: "unlimited" })));
    expect(unlimited.totalNetCents).toBe(18000);
  });

  it("another organization's figures never leak in (and RLS blocks a forged organization id)", async () => {
    const own = await run((tx) => revenueSummary(tx, { ...f(), organizationId: A.orgId }), B);
    expect(own.totalNetCents).toBe(0);
    const other = await run((tx) => revenueSummary(tx, f()), A);
    expect(other.totalNetCents).toBe(0);
    expect(other.attendance.total).toBe(0);
    expect((await run((tx) => campaignReportRows(tx, { organizationId: R.orgId, from: addHours(NOW, -24 * 28), to: NOW }), B))).toHaveLength(0);
  });

  it("campaign table separates direct / estimated / unattributed and refuses to invent lift without a holdout", async () => {
    const rows = await run((tx) => campaignReportRows(tx, { organizationId: R.orgId, from: addHours(NOW, -24 * 28), to: NOW }));
    const none = rows.find((r) => r.id === campaignNoHoldout)!;
    expect(none.results.bookingLift.reliability).toBe("no_holdout");
    expect(none.results.costPerIncrementalBookingCents).toBeNull();
    expect(none.results.incrementalRevenueCents).toBeNull();
    expect(none.results.bookingLiftNote).toMatch(/observational/i);
    expect(none.unattributed).toEqual({ bookings: 0, revenueCents: 0 });
    expect(none.results.directBookings).toBe(2);

    const hold = rows.find((r) => r.id === campaignHoldout)!;
    expect(hold.results.bookingLift.reliability).toBe("insufficient_sample");
    expect(hold.results.treatment).toBe(1);
    expect(hold.results.holdout).toBe(1);
    expect(hold.results.directBookings).toBe(1);
    expect(hold.unattributed.bookings).toBe(1); // the holdout member's booking is kept for comparison, never claimed
    expect(hold.unattributed.revenueCents).toBe(3000);
    expect(hold.results.grossRevenueCents.estimated).toBe(3000);
    expect(hold.results.caveat).toMatch(/Do not treat/);
  });

  it("records revenue events by attribution class", async () => {
    const s = await run((tx) => revenueSummary(tx, f()));
    const est = s.recorded.filter((r) => r.attribution === "estimated").reduce((n, r) => n + r.cents, 0);
    const unattr = s.recorded.filter((r) => r.attribution === "unattributed").reduce((n, r) => n + r.cents, 0);
    expect(est).toBe(3 * 3000);
    expect(unattr).toBe(3000);
  });
});
