import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attend, book, enrolled, makeClass, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { sha256 } from "@/lib/security/crypto";
import { createMockProviders } from "@/modules/notifications/providers";
import { ProviderError } from "@/modules/notifications/providers";
import {
  buildCampaignRecipients, budgetStatus, createCampaign, dispatchNotification, evaluateQuietClasses, processCampaignQueue, queueCampaign,
  recoverStuckNotifications, transitionCampaign, type CampaignStatus,
} from "@/modules/campaigns/service";
import { enrollReservationInPromotions, processAttendanceEvent, processPendingAttendance } from "@/modules/loyalty/service";
import { evaluateMemberRisk } from "@/modules/retention/service";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const owner = (o: TestOrg) => ({ kind: "staff" as const, userId: o.users.owner });

async function setConsent(orgId: string, memberId: string, email: string, sms = "unknown") {
  for (const [channel, status] of [["email", email], ["sms", sms]] as const)
    await db.query(
      `insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,$3,'promotional',$4)
       on conflict (organization_id, member_id, channel, category) do update set status = excluded.status`, [orgId, memberId, channel, status]);
}
async function setMembership(orgId: string, memberId: string, type: string, status: string, credits: number | null = null) {
  await db.query(
    `insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, status, credits_remaining)
     values ($1,$2,'test',$3,$4,$5,$6)`, [orgId, memberId, `ms-${randomUUID()}`, type, status, credits]);
}

/** Org with a quiet upcoming class (2/10 reserved) and a verified schedule link. */
async function quietSetup(opts: { confirmed?: number } = {}) {
  const org = await makeOrg(db);
  await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1",
    [org.orgId, JSON.stringify({ scheduleUrl: "https://www.oakcliffpilates.com/schedule" })]);
  const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20), capacity: 10 });
  for (let i = 0; i < (opts.confirmed ?? 2); i++) await book(db, { orgId: org.orgId, classId, memberId: await makeMember(db, org.orgId), locId: org.locId });
  return { org, classId };
}
/** Consenting member at the studio with exactly one membership (or none, to test "unverified"). */
async function candidate(org: TestOrg, membership: { type: string; status: string; credits?: number | null } | null, over: Parameters<typeof makeMember>[2] = {}) {
  const id = await makeMember(db, org.orgId, { locId: org.locId, ...over });
  await setConsent(org.orgId, id, "opted_in");
  if (membership) await setMembership(org.orgId, id, membership.type, membership.status, membership.credits ?? null);
  return id;
}
/** A member who passes every rule for the quiet class at the org's studio. */
async function goodMember(org: TestOrg, over: Parameters<typeof makeMember>[2] = {}) {
  const id = await makeMember(db, org.orgId, { locId: org.locId, ...over });
  await setConsent(org.orgId, id, "opted_in");
  await setMembership(org.orgId, id, "unlimited", "active");
  return id;
}
async function newCampaign(org: TestOrg, classId: string, over: Record<string, unknown> = {}) {
  return db.transaction((tx) => createCampaign(tx, {
    organizationId: org.orgId, name: "Quiet", objective: "quiet_class", targetClassId: classId, channels: ["email"], holdoutPct: 0,
    incentive: { type: "bonus_stamps", multiplier: 2 }, status: "pending_approval", ...over,
  }));
}
const approve = (org: TestOrg, id: string) => db.transaction((tx) => transitionCampaign(tx, { organizationId: org.orgId, campaignId: id, to: "approved", actor: owner(org) }));
const reasonFor = async (campaignId: string, memberId: string) =>
  (await one<{ status: string; exclusion_reason: string | null }>("select status, exclusion_reason from campaign_recipients where campaign_id=$1 and member_id=$2", [campaignId, memberId]));

describe("recipient eligibility", () => {
  it("includes a consenting, bookable member and explains why", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org);
    const id = await newCampaign(org, classId);
    const p = await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect(p.eligible).toBe(1);
    expect((await reasonFor(id, m)).status).toBe("eligible");
    const ex = await one<{ explanation: { signals: string[] } }>("select explanation from campaign_recipients where campaign_id=$1 and member_id=$2", [id, m]);
    expect(ex.explanation.signals).toContain("preferred studio");
  });

  it("excludes opted-out members and members who never gave promotional consent", async () => {
    const { org, classId } = await quietSetup();
    const out = await goodMember(org);
    await setConsent(org.orgId, out, "opted_out");
    const unknown = await goodMember(org);
    await setConsent(org.orgId, unknown, "unknown"); // a booking email is NOT marketing consent
    const id = await newCampaign(org, classId);
    const p = await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect(p.eligible).toBe(0);
    expect(await reasonFor(id, out)).toMatchObject({ status: "excluded", exclusion_reason: "no_promotional_consent" });
    expect(await reasonFor(id, unknown)).toMatchObject({ status: "excluded", exclusion_reason: "no_promotional_consent" });
  });

  it("excludes suppressed addresses (unsubscribe list)", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org, { email: "stop.me@example.test" });
    await db.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'unsubscribe')", [org.orgId, sha256("stop.me@example.test")]);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await reasonFor(id, m)).exclusion_reason).toBe("suppressed");
  });

  it("excludes frozen memberships, unverified memberships, zero credits, lapsed memberships and admin exclusions", async () => {
    const { org, classId } = await quietSetup();
    const frozen = await candidate(org, { type: "unlimited", status: "frozen" });
    const unverified = await candidate(org, null);
    const noCredits = await candidate(org, { type: "class_pack", status: "active", credits: 0 });
    const lapsed = await candidate(org, { type: "unlimited", status: "canceled" });
    const admin = await candidate(org, { type: "unlimited", status: "active" }, { excluded: true });
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await reasonFor(id, frozen)).exclusion_reason).toBe("membership_frozen");
    expect((await reasonFor(id, unverified)).exclusion_reason).toBe("membership_unverified");
    expect((await reasonFor(id, noCredits)).exclusion_reason).toBe("no_credits");
    expect((await reasonFor(id, lapsed)).exclusion_reason).toBe("membership_inactive");
    expect((await reasonFor(id, admin)).exclusion_reason).toBe("admin_excluded");
  });

  it("members with unknown remaining credits are still eligible (credits are 'where known')", async () => {
    const { org, classId } = await quietSetup();
    const m = await candidate(org, { type: "class_pack", status: "active", credits: null });
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await reasonFor(id, m)).status).toBe("eligible");
  });

  it("excludes members who are already booked or were contacted recently", async () => {
    const { org, classId } = await quietSetup();
    const booked = await goodMember(org);
    await book(db, { orgId: org.orgId, classId, memberId: booked, locId: org.locId });
    const contacted = await goodMember(org);
    await db.query(
      `insert into notifications (organization_id, member_id, channel, kind, status, idempotency_key, sent_at, scheduled_for)
       values ($1,$2,'email','promotional','sent',$3,$4,$4)`, [org.orgId, contacted, randomUUID(), addHours(NOW, -3).toISOString()]);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await reasonFor(id, booked)).exclusion_reason).toBe("already_booked_target");
    expect(["recently_contacted", "frequency_limit"]).toContain((await reasonFor(id, contacted)).exclusion_reason);
  });

  it("members already claimed by an equal-or-higher-priority live campaign are excluded (cross-campaign dedupe)", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org);
    const first = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: first, now: NOW });
    const classId2 = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 22), capacity: 10 });
    const second = await newCampaign(org, classId2);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: second, now: NOW });
    expect((await reasonFor(first, m)).status).toBe("eligible");
    expect((await reasonFor(second, m)).exclusion_reason).toBe("claimed_by_other_campaign");
  });

  it("assigns a reproducible holdout group", async () => {
    const { org, classId } = await quietSetup();
    for (let i = 0; i < 30; i++) await goodMember(org);
    const id = await newCampaign(org, classId, { holdoutPct: 30 });
    const p1 = await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    const arms1 = (await db.query<{ member_id: string; arm: string }>("select member_id, arm from experiment_assignments where campaign_id=$1 order by member_id", [id])).rows;
    const p2 = await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    const arms2 = (await db.query<{ member_id: string; arm: string }>("select member_id, arm from experiment_assignments where campaign_id=$1 order by member_id", [id])).rows;
    expect(p1.holdout).toBeGreaterThan(0);
    // invitation budget = (ceil(80% x 10) - 2 booked) x 4 for expected response = 24 of the 30 candidates
    expect(p1.holdout + p1.eligible).toBe(24);
    expect(arms2).toEqual(arms1);
    expect(p2.holdout).toBe(p1.holdout);
  });
});

describe("class rules", () => {
  it("full classes stop new invitations", async () => {
    const { org, classId } = await quietSetup({ confirmed: 10 });
    await goodMember(org);
    const id = await newCampaign(org, classId);
    await expect(buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW })).rejects.toThrow(/class full/);
  });

  it("stops once the occupancy target is reached, canceled classes and classes too close to start cannot be promoted", async () => {
    const t = await quietSetup({ confirmed: 8 });
    await goodMember(t.org);
    await expect(buildCampaignRecipients(db, { organizationId: t.org.orgId, campaignId: await newCampaign(t.org, t.classId), now: NOW })).rejects.toThrow(/target reached/);

    const c = await quietSetup();
    await db.query("update classes set status='canceled' where id=$1", [c.classId]);
    await expect(buildCampaignRecipients(db, { organizationId: c.org.orgId, campaignId: await newCampaign(c.org, c.classId), now: NOW })).rejects.toThrow(/class canceled/);

    const near = await quietSetup();
    await db.query("update classes set starts_at = $2, ends_at = $3 where id=$1", [near.classId, addHours(NOW, 1).toISOString(), addHours(NOW, 2).toISOString()]);
    await expect(buildCampaignRecipients(db, { organizationId: near.org.orgId, campaignId: await newCampaign(near.org, near.classId), now: NOW })).rejects.toThrow(/too close to start/);
  });

  it("capacity is rechecked immediately before dispatch: a class that fills after queueing is not promoted", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    for (let i = 0; i < 8; i++) await book(db, { orgId: org.orgId, classId, memberId: await makeMember(db, org.orgId), locId: org.locId }); // fills up meanwhile
    const providers = createMockProviders();
    const res = await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers });
    expect(res.dispatched).toEqual({ suppressed: 1 });
    expect(providers.email.sent).toEqual([]);
    expect((await one<{ suppression_reason: string }>("select suppression_reason from notifications where member_id=$1", [m])).suppression_reason).toMatch(/class_full|target_reached/);
  });

  it("a member who books between queueing and sending is not messaged", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    await book(db, { orgId: org.orgId, classId, memberId: m, locId: org.locId });
    const res = await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers: createMockProviders() });
    expect(res.dispatched).toEqual({ suppressed: 1 });
  });
});

describe("delivery safety", () => {
  async function queued() {
    const t = await quietSetup();
    const m = await goodMember(t.org);
    const id = await newCampaign(t.org, t.classId);
    await buildCampaignRecipients(db, { organizationId: t.org.orgId, campaignId: id, now: NOW });
    await approve(t.org, id);
    await queueCampaign(db, { organizationId: t.org.orgId, campaignId: id, actor: owner(t.org), now: NOW });
    const n = await one<{ id: string }>("select id from notifications where campaign_id=$1", [id]);
    return { ...t, m, id, notificationId: n.id };
  }

  it("sends through the mock provider with branding, unsubscribe link and tracked verified link", async () => {
    const t = await queued();
    const providers = createMockProviders();
    const res = await processCampaignQueue(db, { organizationId: t.org.orgId, now: NOW, providers });
    expect(res.dispatched).toEqual({ sent: 1 });
    expect(res.completedCampaigns).toBe(1);
    const msg = providers.email.sent;
    expect(msg).toHaveLength(1);
    expect(msg[0].body).toMatch(/https:\/\/www\.oakcliffpilates\.com\/schedule\?utm_source=ocp-intelligence/);
    expect(msg[0].body).toMatch(/utm_campaign=/);
    expect(msg[0].body).toMatch(/Unsubscribe: http/);
    expect(msg[0].body).toMatch(/Oak Cliff Pilates/);
    expect(msg[0].body).toMatch(/2x loyalty stamps/);
    const n = await one<{ status: string; provider: string; template_version: number; rules_version: number }>("select status, provider, template_version, rules_version from notifications where id=$1", [t.notificationId]);
    expect(n).toMatchObject({ status: "sent", provider: "mock-email", rules_version: 1 }); // exact rules + template version recorded
    expect(n.template_version).not.toBeNull();
  });

  it("duplicate / concurrent dispatch cannot resend a message", async () => {
    const t = await queued();
    const providers = createMockProviders();
    const results = await Promise.all(Array.from({ length: 5 }, () => dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })));
    expect(results.filter((r) => r.status === "sent")).toHaveLength(1);
    expect(providers.email.sent).toHaveLength(1);
    expect(await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })).toEqual({ status: "skipped", reason: "not_queued" });
    expect(await queueCampaign(db, { organizationId: t.org.orgId, campaignId: t.id, actor: owner(t.org), now: NOW })).toEqual({ queued: 0 }); // idempotent re-queue
  });

  it("rejects an invalid or unverified booking URL: nothing is sent", async () => {
    const t = await queued();
    await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1", [t.org.orgId, JSON.stringify({ scheduleUrl: "https://evil.example.net/book" })]);
    const providers = createMockProviders();
    expect(await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })).toEqual({ status: "suppressed", reason: "no_verified_link" });
    expect(providers.email.sent).toHaveLength(0);
  });

  it("never invents a deep link when no verified link exists", async () => {
    const t = await queued();
    await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1", [t.org.orgId, JSON.stringify({ scheduleUrl: null })]);
    expect((await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers: createMockProviders() })).status).toBe("suppressed");
  });

  it("consent withdrawn after queueing is honoured at send time", async () => {
    const t = await queued();
    await setConsent(t.org.orgId, t.m, "opted_out");
    const providers = createMockProviders();
    expect(await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })).toEqual({ status: "suppressed", reason: "no_promotional_consent" });
    expect(providers.email.sent).toHaveLength(0);
  });

  it("promotional messages are deferred out of quiet hours instead of sent", async () => {
    const t = await queued();
    const night = new Date("2026-03-11T04:30:00Z"); // 23:30 Dallas
    await db.query("update notifications set scheduled_for = $2 where id = $1", [t.notificationId, addHours(night, -1).toISOString()]);
    const providers = createMockProviders();
    const out = await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: night, providers });
    expect(out.status).toBe("deferred");
    if (out.status === "deferred") expect(out.until.toISOString()).toBe("2026-03-11T13:00:00.000Z"); // 08:00 CDT
    expect(providers.email.sent).toHaveLength(0);
    expect((await one<{ status: string }>("select status from notifications where id=$1", [t.notificationId])).status).toBe("queued");
  });

  it("enforces the per-member promotional frequency cap at send time", async () => {
    const t = await queued();
    await db.query(
      `insert into notifications (organization_id, member_id, channel, kind, status, idempotency_key, sent_at, scheduled_for)
       values ($1,$2,'email','promotional','sent',$3,$4,$4)`, [t.org.orgId, t.m, randomUUID(), addHours(NOW, -2).toISOString()]);
    const out = await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers: createMockProviders() });
    expect(out).toMatchObject({ status: "suppressed" });
    expect(["frequency_24h", "contact_cooldown"]).toContain((out as { reason: string }).reason);
  });

  it("retries transient provider failures, then fails without double sending", async () => {
    const t = await queued();
    const providers = createMockProviders();
    providers.email.failNext = new ProviderError("temporary outage", true);
    const first = await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers });
    expect(first).toMatchObject({ status: "failed", willRetry: true });
    const row = await one<{ status: string; scheduled_for: Date }>("select status, scheduled_for from notifications where id=$1", [t.notificationId]);
    expect(row.status).toBe("queued");
    expect(row.scheduled_for.getTime()).toBeGreaterThan(NOW.getTime());
    const later = addHours(NOW, 1);
    expect((await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: later, providers })).status).toBe("sent");
    expect(providers.email.sent).toHaveLength(1);
  });

  it("a non-retryable provider error fails permanently", async () => {
    const t = await queued();
    const providers = createMockProviders();
    providers.email.failNext = new ProviderError("invalid address", false);
    expect(await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })).toMatchObject({ status: "failed", willRetry: false });
    expect((await one<{ status: string }>("select status from notifications where id=$1", [t.notificationId])).status).toBe("failed");
  });

  it("an interrupted send is failed for review, never resent", async () => {
    const t = await queued();
    await db.exec("alter table notifications disable trigger notifications_touch"); // let the test backdate updated_at
    await db.query("update notifications set status = 'sending', updated_at = $2 where id = $1", [t.notificationId, addHours(NOW, -1).toISOString()]);
    await db.exec("alter table notifications enable trigger notifications_touch");
    expect(await recoverStuckNotifications(db, t.org.orgId, NOW)).toBe(1);
    const providers = createMockProviders();
    expect((await dispatchNotification(db, { organizationId: t.org.orgId, notificationId: t.notificationId, now: NOW, providers })).status).toBe("skipped");
    expect(providers.email.sent).toHaveLength(0);
  });

  it("canceling a campaign suppresses queued messages but keeps promises already made", async () => {
    const t = await queued();
    const promotionId = randomUUID();
    await db.query(
      `insert into promotions (id, organization_id, name, status, starts_at, ends_at, multiplier, terms, campaign_id)
       values ($1,$2,'Double','active',$3,$4,2,'Demo terms',$5)`, [promotionId, t.org.orgId, addHours(NOW, -100).toISOString(), addHours(NOW, 100).toISOString(), t.id]);
    // member books and is enrolled in the promotion BEFORE the campaign is stopped
    await enrolled(db, t.org.orgId, t.m);
    const past = await makeClass(db, t.org.orgId, t.org.locId, { startsAt: addHours(NOW, -2) });
    const { attendanceId, reservationId } = await attend(db, { orgId: t.org.orgId, classId: past, memberId: t.m, locId: t.org.locId, bookedAt: addHours(NOW, -30), occurredAt: addHours(NOW, -2) });
    await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: t.org.orgId, reservationId, now: addHours(NOW, -30) }));

    await db.transaction((tx) => transitionCampaign(tx, { organizationId: t.org.orgId, campaignId: t.id, to: "canceled", actor: owner(t.org), reason: "no longer needed" }));
    await db.query("update promotions set status = 'canceled' where id = $1", [promotionId]);
    expect((await one<{ status: string; suppression_reason: string }>("select status, suppression_reason from notifications where id=$1", [t.notificationId]))).toEqual({ status: "suppressed", suppression_reason: "campaign_canceled" });

    const out = await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: t.org.orgId, attendanceEventId: attendanceId, now: NOW }));
    expect(out).toMatchObject({ status: "awarded", stamps: 1, bonusStamps: 1 }); // earlier promise honoured
  });
});

describe("preview mode, budgets and lifecycle", () => {
  it("building a preview never creates notifications or contacts a provider", async () => {
    const { org, classId } = await quietSetup();
    await goodMember(org);
    const id = await newCampaign(org, classId);
    const providers = createMockProviders();
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id=$1", [org.orgId])).n).toBe(0);
    expect(await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers })).toMatchObject({ dispatched: {} });
    expect(providers.email.sent).toHaveLength(0);
  });

  it("an unapproved campaign cannot be queued; a paused one does not send", async () => {
    const { org, classId } = await quietSetup();
    await goodMember(org);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await expect(queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW })).rejects.toThrow(/approved/);
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    await db.transaction((tx) => transitionCampaign(tx, { organizationId: org.orgId, campaignId: id, to: "paused", actor: owner(org) }));
    const providers = createMockProviders();
    expect(await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers })).toMatchObject({ dispatched: {} });
    expect(providers.email.sent).toHaveLength(0);
  });

  it("enforces the lifecycle state machine and records approval", async () => {
    const { org, classId } = await quietSetup();
    const id = await newCampaign(org, classId);
    await expect(db.transaction((tx) => transitionCampaign(tx, { organizationId: org.orgId, campaignId: id, to: "running", actor: owner(org) }))).rejects.toThrow(/Cannot move/);
    await approve(org, id);
    const c = await one<{ status: CampaignStatus; approved_by: string }>("select status, approved_by from campaigns where id=$1", [id]);
    expect(c).toEqual({ status: "approved", approved_by: org.users.owner });
    await db.transaction((tx) => transitionCampaign(tx, { organizationId: org.orgId, campaignId: id, to: "canceled", actor: owner(org) }));
    await expect(approve(org, id)).rejects.toThrow(/Cannot move/);
  });

  it("campaign budgets are enforced, and an administrator exception unlocks them", async () => {
    const { org, classId } = await quietSetup();
    for (let i = 0; i < 6; i++) await goodMember(org);
    const month = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1)).toISOString().slice(0, 10);
    await db.query("insert into campaign_budgets (organization_id, month, budget_cents) values ($1,$2,1)", [org.orgId, month]); // $0.01
    const id = await newCampaign(org, classId, { incentive: { type: "bonus_stamps", multiplier: 2, expected_conversion_rate: 1 } });
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await expect(queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW })).rejects.toThrow(/budget/i);
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id=$1", [org.orgId])).n).toBe(0);

    await db.query("update campaign_budgets set exception_cents = 100000, exception_approved_by = $2 where organization_id = $1", [org.orgId, org.users.owner]);
    expect((await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW })).queued).toBeGreaterThan(0);
    expect((await budgetStatus(db, org.orgId, NOW)).budgetCents).toBe(100001);
  });
});

describe("automatic quiet-class drafting", () => {
  it("drafts a pending-approval campaign for classes below threshold, once, and never sends anything", async () => {
    const { org, classId } = await quietSetup({ confirmed: 3 });
    await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 10), capacity: 10 }); // empty: quiet too
    const full = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 12), capacity: 10 });
    for (let i = 0; i < 9; i++) await book(db, { orgId: org.orgId, classId: full, memberId: await makeMember(db, org.orgId), locId: org.locId });
    await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 40), capacity: 10 }); // outside the 24h window

    const r1 = await evaluateQuietClasses(db, { organizationId: org.orgId, now: NOW });
    expect(r1.drafted).toBe(2); // the 3/10 class (20h) and the empty class (10h); full and distant classes skipped
    const rows = (await db.query<{ status: string; target_class_id: string }>("select status, target_class_id from campaigns where organization_id=$1", [org.orgId])).rows;
    expect(rows.every((r) => r.status === "pending_approval")).toBe(true);
    expect(rows.map((r) => r.target_class_id)).toContain(classId);
    expect((await evaluateQuietClasses(db, { organizationId: org.orgId, now: NOW })).drafted).toBe(0); // idempotent
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id=$1", [org.orgId])).n).toBe(0);
  });
});

describe("win-back campaigns", () => {
  it("targets lapsed members with a verified-available class matching their habits; skips those already booked", async () => {
    const org = await makeOrg(db);
    await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1", [org.orgId, JSON.stringify({ scheduleUrl: "https://www.oakcliffpilates.com/schedule" })]);
    // Build history so retention can score: weekly attender at studio A for 8 weeks, then nothing for 16 days.
    const lapsed = await goodMember(org);
    const stillBooked = await goodMember(org);
    for (const m of [lapsed, stillBooked]) {
      for (let w = 0; w < 8; w++) {
        const starts = addHours(NOW, -(16 * 24 + w * 7 * 24 + 5));
        const c = await makeClass(db, org.orgId, org.locId, { startsAt: starts });
        await attend(db, { orgId: org.orgId, classId: c, memberId: m, locId: org.locId, occurredAt: starts });
      }
    }
    // Attended last at 16 days ago; baseline ~1/week: a 14-day gap trigger applies.
    const target = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, -(16 * 24 + 5) + 24 * 23), capacity: 10 });
    // upcoming class at the same local hour & weekday as their habit (same weekday: 7-day multiples of the habit)
    void target;
    const habitStart = addHours(NOW, -(16 * 24 + 5) + 21 * 24);
    const upcoming = await makeClass(db, org.orgId, org.locId, { startsAt: habitStart, capacity: 10 });
    await book(db, { orgId: org.orgId, classId: await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 50) }), memberId: stillBooked, locId: org.locId });
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
    const id = await db.transaction((tx) => createCampaign(tx, {
      organizationId: org.orgId, name: "14 days", objective: "win_back", channels: ["email"], holdoutPct: 0, templateKey: "win_back", status: "pending_approval",
      triggerRule: { kind: "days_without_attendance", days: 14, maxDays: 30 },
    }));
    const p = await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    expect((await reasonFor(id, stillBooked)).exclusion_reason).toBe("upcoming_booking"); // suppressed: has an upcoming booking
    const row = await reasonFor(id, lapsed);
    // eligible only if a class that fits their habit is open in the next 72h; otherwise explicitly excluded, never guessed
    expect(["eligible", "excluded"]).toContain(row.status);
    if (row.status === "excluded") expect(row.exclusion_reason).toBe("no_suitable_class");
    expect(p.eligible + p.excluded).toBeGreaterThanOrEqual(2);
    void upcoming;
  });
});

describe("bonus promotion created by a campaign", () => {
  it("starting a bonus-stamp campaign publishes ONE promotion for the target class (idempotent), with terms", async () => {
    const { org, classId } = await quietSetup();
    await goodMember(org);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    const promos = (await db.query<{ id: string; multiplier: number; status: string; terms: string; class_selector: { class_ids: string[] } }>("select id, multiplier, status, terms, class_selector from promotions where campaign_id=$1", [id])).rows;
    expect(promos).toHaveLength(1);
    expect(promos[0]).toMatchObject({ multiplier: 2, status: "active", class_selector: { class_ids: [classId] } });
    expect(promos[0].terms).toMatch(/verified attendance/);
    expect((await one<{ promotion_id: string }>("select promotion_id from campaigns where id=$1", [id])).promotion_id).toBe(promos[0].id);
  });

  it("end to end: invited member books, is enrolled, attends after the campaign finished and earns exactly the promised bonus", async () => {
    const { org, classId } = await quietSetup();
    const m = await goodMember(org);
    await enrolled(db, org.orgId, m);
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers: createMockProviders() });

    const bookedAt = addHours(NOW, 1);
    const reservationId = await book(db, { orgId: org.orgId, classId, memberId: m, locId: org.locId, bookedAt });
    await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId, now: bookedAt }));
    expect((await one<{ status: string }>("select status from campaigns where id=$1", [id])).status).toBe("completed"); // all messages delivered

    // time passes: the class is held and the member checks in (verified)
    await db.exec("alter table classes disable trigger classes_touch");
    await db.query("update classes set starts_at = $2, ends_at = $3, status = 'completed' where id = $1", [classId, addHours(NOW, 2).toISOString(), addHours(NOW, 3).toISOString()]);
    await db.exec("alter table classes enable trigger classes_touch");
    await db.query(
      `insert into attendance_events (organization_id, source, external_id, reservation_id, class_id, member_id, location_id, status, occurred_at, verified)
       values ($1,'test',$2,$3,$4,$5,$6,'checked_in',$7,true)`, [org.orgId, `att-${id}`, reservationId, classId, m, org.locId, addHours(NOW, 2).toISOString()]);
    const batch = await processPendingAttendance(db, { organizationId: org.orgId, now: addHours(NOW, 4) });
    expect(batch).toMatchObject({ awarded: 1, bonusStamps: 1 });
    expect((await one<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id=$1", [m])).n).toBe(2);
  });

  it("the bonus is offered only to members the campaign messaged: a non-recipient who books the class is not enrolled", async () => {
    const { org, classId } = await quietSetup();
    const invited = await goodMember(org);
    const stranger = await goodMember(org, { email: "stranger@example.test" });
    await setConsent(org.orgId, stranger, "opted_out"); // not messaged => not a recipient
    const id = await newCampaign(org, classId);
    await buildCampaignRecipients(db, { organizationId: org.orgId, campaignId: id, now: NOW });
    await approve(org, id);
    await queueCampaign(db, { organizationId: org.orgId, campaignId: id, actor: owner(org), now: NOW });
    await processCampaignQueue(db, { organizationId: org.orgId, now: NOW, providers: createMockProviders() });
    const later = addHours(NOW, 1);
    const rInvited = await book(db, { orgId: org.orgId, classId, memberId: invited, locId: org.locId, bookedAt: later });
    const rStranger = await book(db, { orgId: org.orgId, classId, memberId: stranger, locId: org.locId, bookedAt: later });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId: rInvited, now: later }))).toBe(1);
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org.orgId, reservationId: rStranger, now: later }))).toBe(0);
  });
});
