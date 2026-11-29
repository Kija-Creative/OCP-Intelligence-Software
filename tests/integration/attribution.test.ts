import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { book, makeClass, makeMember, makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { createCampaign } from "@/modules/campaigns/service";
import { campaignResults, reconcileCampaignAttribution } from "@/modules/attribution/service";
import { liftStats, meanLift } from "@/modules/attribution/stats";

describe("lift statistics", () => {
  it("without a holdout, nothing is reported as incremental", () => {
    const r = liftStats({ nTreatment: 100, convertedTreatment: 40, nHoldout: 0, convertedHoldout: 0 });
    expect(r).toMatchObject({ reliability: "no_holdout", incrementalConversions: 0, lift: 0 });
  });
  it("small groups are flagged unreliable even with a big difference", () => {
    expect(liftStats({ nTreatment: 12, convertedTreatment: 9, nHoldout: 8, convertedHoldout: 1 }).reliability).toBe("insufficient_sample");
  });
  it("a large, clear difference is significant and scales to treated members", () => {
    const r = liftStats({ nTreatment: 300, convertedTreatment: 120, nHoldout: 100, convertedHoldout: 20 });
    expect(r.lift).toBeCloseTo(0.2, 6);
    expect(r.reliability).toBe("significant");
    expect(r.ciLow).toBeGreaterThan(0);
    expect(r.incrementalConversions).toBeCloseTo(60, 6);
  });
  it("noise is not called an effect", () => {
    expect(liftStats({ nTreatment: 100, convertedTreatment: 22, nHoldout: 100, convertedHoldout: 20 }).reliability).toBe("not_significant");
  });
  it("negative lift is reported as negative", () => {
    expect(liftStats({ nTreatment: 200, convertedTreatment: 20, nHoldout: 200, convertedHoldout: 60 })).toMatchObject({ reliability: "significant" });
    expect(liftStats({ nTreatment: 200, convertedTreatment: 20, nHoldout: 200, convertedHoldout: 60 }).lift).toBeLessThan(0);
  });
  it("mean lift scales per-member difference to treated members with an interval", () => {
    const r = meanLift({ n: 100, mean: 30, variance: 400 }, { n: 100, mean: 20, variance: 400 });
    expect(r.perMember).toBe(10);
    expect(r.total).toBe(1000);
    expect(r.ciLow).toBeLessThan(r.total);
    expect(r.ciHigh).toBeGreaterThan(r.total);
  });
});

describe("campaign attribution and results", () => {
  let db: Database;
  let org: Awaited<ReturnType<typeof makeOrg>>;
  let campaignId: string;
  let targetClass: string;
  const treatment: string[] = [];
  const holdout: string[] = [];
  const sentAt = addHours(NOW, -5);

  beforeAll(async () => {
    db = await createTestDb();
    org = await makeOrg(db);
    targetClass = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20), capacity: 200 });
    campaignId = await db.transaction((tx) => createCampaign(tx, {
      organizationId: org.orgId, name: "Attribution", objective: "quiet_class", targetClassId: targetClass, status: "completed", holdoutPct: 33,
    }));
    for (let i = 0; i < 90; i++) {
      const m = await makeMember(db, org.orgId);
      const isHold = i >= 60;
      (isHold ? holdout : treatment).push(m);
      await db.query("insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,$4,'t')", [org.orgId, campaignId, m, isHold ? "holdout" : "treatment"]);
      let notificationId: string | null = null;
      if (!isHold) {
        notificationId = randomUUID();
        await db.query(
          `insert into notifications (id, organization_id, member_id, campaign_id, channel, kind, status, idempotency_key, sent_at, scheduled_for, cost_cents)
           values ($1,$2,$3,$4,'sms','promotional','sent',$5,$6,$6,1)`, [notificationId, org.orgId, m, campaignId, randomUUID(), sentAt.toISOString()]);
      }
      await db.query(
        `insert into campaign_recipients (organization_id, campaign_id, member_id, target_class_id, status, notification_id) values ($1,$2,$3,$4,$5,$6)`,
        [org.orgId, campaignId, m, targetClass, isHold ? "holdout" : "sent", notificationId]);
    }
    // 30 of 60 treated members and 6 of 30 holdout members book the promoted class afterwards.
    for (const m of treatment.slice(0, 30)) await book(db, { orgId: org.orgId, classId: targetClass, memberId: m, locId: org.locId, bookedAt: addHours(NOW, -1) });
    for (const m of holdout.slice(0, 6)) await book(db, { orgId: org.orgId, classId: targetClass, memberId: m, locId: org.locId, bookedAt: addHours(NOW, -1) });
    // A booking BEFORE the message must never be attributed.
    const earlier = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 40) });
    await book(db, { orgId: org.orgId, classId: earlier, memberId: treatment[59], locId: org.locId, bookedAt: addHours(NOW, -9) });
    // A purchase by one treated member after exposure (estimated), one by a holdout member (unattributed).
    await db.query("insert into purchase_records (organization_id, source, external_id, member_id, purchased_at, kind, amount_cents) values ($1,'t','p1',$2,$3,'drop_in',3000)", [org.orgId, treatment[0], addHours(NOW, -2).toISOString()]);
    await db.query("insert into purchase_records (organization_id, source, external_id, member_id, purchased_at, kind, amount_cents) values ($1,'t','p2',$2,$3,'drop_in',3000)", [org.orgId, holdout[0], addHours(NOW, -2).toISOString()]);
  });
  afterAll(async () => db.close());

  it("classifies direct, estimated and unattributed outcomes and never attributes pre-message bookings", async () => {
    const r = await reconcileCampaignAttribution(db, { organizationId: org.orgId, now: NOW });
    expect(r.events).toBeGreaterThan(0);
    const rows = (await db.query<{ attribution: string; event_type: string; n: number }>(
      "select attribution, event_type, count(*)::int n from campaign_attribution where campaign_id=$1 group by 1,2 order by 1,2", [campaignId])).rows;
    const n = (a: string, t: string) => rows.find((x) => x.attribution === a && x.event_type === t)?.n ?? 0;
    expect(n("direct", "booking")).toBe(30);
    expect(n("unattributed", "booking")).toBe(6); // holdout members' bookings are comparison data, never claimed
    expect(n("estimated", "purchase")).toBe(1);
    expect(n("unattributed", "purchase")).toBe(1);
    const before = await db.query("select 1 from campaign_attribution where member_id = $1 and event_type = 'booking'", [treatment[59]]);
    expect(before.rowCount).toBe(0);
  });

  it("is idempotent", async () => {
    expect((await reconcileCampaignAttribution(db, { organizationId: org.orgId, now: NOW })).events).toBe(0);
  });

  it("reports lift against the randomised holdout with honest reliability wording", async () => {
    const res = (await campaignResults(db, { organizationId: org.orgId, campaignId }))!;
    expect(res).toMatchObject({ treatment: 60, holdout: 30, sent: expect.any(Number), directBookings: 30 });
    expect(res.bookingLift.rateTreatment).toBeCloseTo(0.5, 6);
    expect(res.bookingLift.rateHoldout).toBeCloseTo(0.2, 6);
    expect(res.bookingLift.lift).toBeCloseTo(0.3, 6);
    expect(res.bookingLift.incrementalConversions).toBeCloseTo(18, 6);
    expect(res.bookingLift.reliability).toBe("significant");
    expect(res.caveat).toMatch(/estimates with intervals, not guarantees/);
    expect(res.costs.communicationCents).toBe(60);
    expect(res.costPerIncrementalBookingCents).toBe(Math.round(60 / 18));
    expect(res.conversionDefinition).toMatch(/promoted class/);
  });

  it("without a holdout, results disclaim causality and report no incremental figures", async () => {
    const o2 = await makeOrg(db);
    const cls = await makeClass(db, o2.orgId, o2.locId, { startsAt: addHours(NOW, 20) });
    const id = await db.transaction((tx) => createCampaign(tx, { organizationId: o2.orgId, name: "No holdout", objective: "quiet_class", targetClassId: cls, status: "completed", holdoutPct: 0 }));
    const m = await makeMember(db, o2.orgId);
    await db.query("insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,'treatment','t')", [o2.orgId, id, m]);
    const res = (await campaignResults(db, { organizationId: o2.orgId, campaignId: id }))!;
    expect(res.bookingLift.reliability).toBe("no_holdout");
    expect(res.incrementalRevenueCents).toBeNull();
    expect(res.costPerIncrementalBookingCents).toBeNull();
    expect(res.caveat).toMatch(/must not be read as incremental/);
  });

  it("results are tenant scoped", async () => {
    const other = await makeOrg(db);
    expect(await campaignResults(db, { organizationId: other.orgId, campaignId })).toBeNull();
  });
});
