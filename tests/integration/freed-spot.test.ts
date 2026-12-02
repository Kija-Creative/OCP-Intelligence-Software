import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attend, book, makeClass, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours, addLocalDays } from "@/lib/time";
import { createMockProviders } from "@/modules/notifications/providers";
import { evaluateFreedSpots, processCampaignQueue } from "@/modules/campaigns/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { simulateLateCancellation } from "@/modules/demo/tools";
import { DEFAULT_SCHEDULE } from "@/lib/jobs/queue";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const TZ = "America/Chicago";
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

async function consent(orgId: string, memberId: string, email = "opted_in") {
  for (const [channel, status] of [["email", email], ["sms", "unknown"]] as const)
    await db.query(
      `insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,$3,'promotional',$4)
       on conflict (organization_id, member_id, channel, category) do update set status = excluded.status`, [orgId, memberId, channel, status]);
}
async function member(org: TestOrg, opts: { consent?: string; locId?: string } = {}) {
  const id = await makeMember(db, org.orgId, { locId: opts.locId ?? org.locId });
  await consent(org.orgId, id, opts.consent ?? "opted_in");
  await db.query("insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, status) values ($1,$2,'test',$3,'unlimited','active')", [org.orgId, id, `ms-${randomUUID()}`]);
  return id;
}
async function instructor(org: TestOrg, name = "Sam K.") {
  const id = randomUUID();
  await db.query("insert into instructors (id, organization_id, source, external_id, name) values ($1,$2,'test',$3,$4)", [id, org.orgId, `i-${id}`, name]);
  return id;
}
/**
 * Weekly attendance history. `shift` moves it away from the freed class's own slot: days (calendar, local) and hours.
 * Default (no shift) is exactly the same local weekday and hour, every week for 8 weeks.
 */
async function history(org: TestOrg, memberId: string, ref: Date, o: { weeks?: number; shift?: { days: number; hours: number }; locId?: string; instructorId?: string | null; endsDaysAgo?: number } = {}) {
  for (let k = 1; k <= (o.weeks ?? 8); k++) {
    let starts = addLocalDays(ref, -7 * k + (o.shift?.days ?? 0), TZ);
    starts = addHours(starts, o.shift?.hours ?? 0);
    if (o.endsDaysAgo) starts = addHours(starts, -24 * o.endsDaysAgo);
    const c = await makeClass(db, org.orgId, o.locId ?? org.locId, { startsAt: starts });
    if (o.instructorId) await db.query("update classes set instructor_id = $2 where id = $1", [c, o.instructorId]);
    await attend(db, { orgId: org.orgId, classId: c, memberId, locId: o.locId ?? org.locId, occurredAt: starts });
  }
}

interface Setup { org: TestOrg; classId: string; startsAt: Date; canceler: string; reservationId: string; slotRegulars: string[]; teacher: string }
/**
 * A class `startsInHours` away (taught by `teacher`) with all but one spot booked, one member who canceled late, and `slotRegulars`
 * consenting members whose own history is exactly this weekday, hour and studio.
 */
async function freedSpot(opts: { startsInHours?: number; capacity?: number; slotRegulars?: number; cancelStatus?: "late_canceled" | "canceled"; canceledHoursBeforeStart?: number } = {}): Promise<Setup> {
  const org = await makeOrg(db);
  await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1", [org.orgId, JSON.stringify({ scheduleUrl: "https://www.oakcliffpilates.com/schedule" })]);
  const startsAt = addHours(NOW, opts.startsInHours ?? 6);
  const capacity = opts.capacity ?? 8;
  const teacher = await instructor(org);
  const classId = await makeClass(db, org.orgId, org.locId, { startsAt, capacity });
  await db.query("update classes set instructor_id = $2 where id = $1", [classId, teacher]);
  for (let i = 0; i < capacity - 1; i++) await book(db, { orgId: org.orgId, classId, memberId: await makeMember(db, org.orgId), locId: org.locId });
  const canceler = await member(org);
  await history(org, canceler, startsAt);
  const reservationId = await book(db, { orgId: org.orgId, classId, memberId: canceler, locId: org.locId, status: opts.cancelStatus ?? "late_canceled" });
  await db.query("update reservations set canceled_at = $2 where id = $1", [reservationId, addHours(startsAt, -(opts.canceledHoursBeforeStart ?? 5)).toISOString()]);
  const slotRegulars: string[] = [];
  for (let i = 0; i < (opts.slotRegulars ?? 3); i++) {
    const m = await member(org);
    await history(org, m, startsAt);
    slotRegulars.push(m);
  }
  return { org, classId, startsAt, canceler, reservationId, slotRegulars, teacher };
}

/** Builds member habit profiles (what the nightly job does), then looks for freed spots. */
async function run(org: TestOrg, now = NOW) {
  await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
  return evaluateFreedSpots(db, { organizationId: org.orgId, now });
}

const freedCampaigns = (orgId: string) =>
  db.query<{ id: string; status: string; holdout_pct: number; channels: string[]; incentive: { multiplier?: number; type?: string }; trigger_rule: { canceled_reservation_id?: string }; stopped_reason: string | null; template_key: string; created_by: string | null }>(
    "select id, status, holdout_pct, channels, incentive, trigger_rule, stopped_reason, template_key, created_by from campaigns where organization_id = $1 and objective = 'last_minute_vacancy' order by created_at", [orgId]).then((r) => r.rows);
const setFreed = (orgId: string, patch: Record<string, unknown>) =>
  db.query("update organization_settings set occupancy_config = coalesce(occupancy_config, '{}'::jsonb) || $2::jsonb where organization_id = $1", [orgId, JSON.stringify({ freedSpot: patch })]);
const recipients = (campaignId: string) =>
  db.query<{ member_id: string; status: string; exclusion_reason: string | null; wave: number | null; rank: number | null; signals: string[] }>(
    `select member_id, status, exclusion_reason, (explanation->>'wave')::int as wave, (explanation->>'rank')::int as rank,
            coalesce(array(select jsonb_array_elements_text(explanation->'signals')), '{}') as signals
       from campaign_recipients where campaign_id = $1`, [campaignId]).then((r) => new Map(r.rows.map((x) => [x.member_id, x] as const)));

describe("freed-spot offers (evaluate_freed_spots)", () => {
  it("drafts ONE offer when a late cancellation leaves a spot, invites likely members, never the person who canceled, and sends nothing", async () => {
    const s = await freedSpot({ slotRegulars: 3 });
    const r = await run(s.org);
    expect(r).toMatchObject({ drafted: 1, autoSent: 0 });
    const [c] = await freedCampaigns(s.org.orgId);
    expect(c).toMatchObject({ status: "pending_approval", holdout_pct: 0, template_key: "last_minute_vacancy", created_by: null });
    expect(c.channels[0]).toBe("sms"); // time-critical: text first, email when there is no SMS consent
    expect(c.incentive).toMatchObject({ type: "bonus_stamps", multiplier: 2 });
    expect(c.trigger_rule.canceled_reservation_id).toBe(s.reservationId);

    const by = await recipients(c.id);
    for (const m of s.slotRegulars) expect(by.get(m)?.status).toBe("eligible");
    expect(by.get(s.canceler)).toMatchObject({ status: "excluded", exclusion_reason: "canceled_this_class" });
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id = $1", [s.org.orgId])).n).toBe(0);
  });

  it("is idempotent: the same cancellation is never offered twice", async () => {
    const s = await freedSpot();
    await run(s.org);
    const again = await evaluateFreedSpots(db, { organizationId: s.org.orgId, now: addHours(NOW, 0.1) });
    expect(again.drafted).toBe(0);
    expect(await freedCampaigns(s.org.orgId)).toHaveLength(1);
  });

  it("counts a plain cancellation only when it was made at short notice", async () => {
    const early = await freedSpot({ cancelStatus: "canceled", canceledHoursBeforeStart: 40 }); // 40 h before the start: plenty of time to refill on its own
    expect((await run(early.org)).drafted).toBe(0);
    const late = await freedSpot({ cancelStatus: "canceled", canceledHoursBeforeStart: 5 });
    expect((await run(late.org)).drafted).toBe(1);
  });

  it("stays quiet when there is nothing to offer: full again, waitlist, too close to the start, or the class is far away", async () => {
    const full = await freedSpot();
    await book(db, { orgId: full.org.orgId, classId: full.classId, memberId: await makeMember(db, full.org.orgId), locId: full.org.locId }); // someone else took the spot
    expect((await run(full.org)).drafted).toBe(0);

    const waitlist = await freedSpot();
    await book(db, { orgId: waitlist.org.orgId, classId: waitlist.classId, memberId: await makeMember(db, waitlist.org.orgId), locId: waitlist.org.locId, status: "waitlisted" });
    expect((await run(waitlist.org)).drafted).toBe(0); // waitlisted members get the spot first

    const close = await freedSpot({ startsInHours: 1 }); // inside the 2 h minimum notice
    expect((await run(close.org)).drafted).toBe(0);

    const far = await freedSpot({ startsInHours: 60, canceledHoursBeforeStart: 30 });
    expect((await run(far.org)).drafted).toBe(0);
  });

  it("works on a nearly full class: one open spot is enough (the quiet-class rules do not apply)", async () => {
    const s = await freedSpot({ capacity: 10 }); // 9 confirmed + the cancellation: 1 open spot of 10 = 90% full
    expect((await run(s.org)).drafted).toBe(1);
  });

  it("records why nothing was offered when nobody is eligible, and does not retry the same cancellation", async () => {
    const s = await freedSpot({ slotRegulars: 0 });
    expect((await run(s.org)).drafted).toBe(0);
    const [c] = await freedCampaigns(s.org.orgId);
    expect(c.status).toBe("canceled");
    expect(c.stopped_reason).toMatch(/No member is eligible/);
    await evaluateFreedSpots(db, { organizationId: s.org.orgId, now: addHours(NOW, 0.1) });
    expect(await freedCampaigns(s.org.orgId)).toHaveLength(1);
  });

  it("never invites a member without promotional consent", async () => {
    const s = await freedSpot({ slotRegulars: 1 });
    const no = await member(s.org, { consent: "unknown" });
    await history(s.org, no, s.startsAt);
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    const by = await recipients(c.id);
    expect(by.get(s.slotRegulars[0])?.status).toBe("eligible");
    expect(by.get(no)?.status).toBe("excluded");
  });

  it("can be switched off", async () => {
    const s = await freedSpot();
    await setFreed(s.org.orgId, { enabled: false });
    expect((await run(s.org)).evaluated).toBe(0);
    expect(await freedCampaigns(s.org.orgId)).toHaveLength(0);
  });

  it("is scoped to one organization", async () => {
    const a = await freedSpot();
    const b = await freedSpot();
    await evaluateMemberRisk(db, { organizationId: a.org.orgId, now: NOW });
    await evaluateMemberRisk(db, { organizationId: b.org.orgId, now: NOW });
    expect((await evaluateFreedSpots(db, { organizationId: a.org.orgId, now: NOW })).drafted).toBe(1);
    expect(await freedCampaigns(b.org.orgId)).toHaveLength(0);
  });
});

describe("who is invited: members likely to come, not anyone", () => {
  it("invites people whose own history says they would come, and nobody else", async () => {
    const s = await freedSpot({ slotRegulars: 1 });
    const slot = s.slotRegulars[0];
    // Same studio, consenting, active... but they come at a different day and hour: not a likely taker.
    const otherTime = await member(s.org);
    await history(s.org, otherTime, s.startsAt, { shift: { days: 2, hours: -6 } });
    // Never attended at all.
    const noHistory = await member(s.org);
    // Used to be a regular at exactly this slot, but has not been in for 40 days: that is a win-back, not a freed spot.
    const lapsed = await member(s.org);
    await history(s.org, lapsed, s.startsAt, { endsDaysAgo: 40 });
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    const by = await recipients(c.id);
    expect(by.get(slot)?.status).toBe("eligible");
    expect(by.has(otherTime)).toBe(false);
    expect(by.has(noHistory)).toBe(false);
    expect(by.has(lapsed)).toBe(false);
  });

  it("invites a member whose favorite instructor is teaching, even at another time and another studio", async () => {
    const s = await freedSpot({ slotRegulars: 1 });
    const fan = await member(s.org, { locId: s.org.locId2 }); // usual studio is the OTHER one
    await history(s.org, fan, s.startsAt, { shift: { days: 3, hours: -8 }, locId: s.org.locId2, instructorId: s.teacher }); // always with this teacher, never at this slot
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    const by = await recipients(c.id);
    expect(by.get(fan)?.status).toBe("eligible");
    expect(by.get(fan)?.signals).toContain("favorite instructor is teaching");
  });

  it("ranks someone's own slot above a teacher's fan, so they are invited first", async () => {
    const s = await freedSpot({ slotRegulars: 1 });
    const fan = await member(s.org, { locId: s.org.locId2 });
    await history(s.org, fan, s.startsAt, { shift: { days: 3, hours: -8 }, locId: s.org.locId2, instructorId: s.teacher });
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    const by = await recipients(c.id);
    expect(by.get(s.slotRegulars[0])!.rank).toBeLessThan(by.get(fan)!.rank!);
    expect(by.get(s.slotRegulars[0])!.signals).toContain("usually attends this day and hour");
  });

  it("does not invite someone who is already booked into another class at that time", async () => {
    const s = await freedSpot({ slotRegulars: 2 });
    const [free, busy] = s.slotRegulars;
    await book(db, { orgId: s.org.orgId, classId: await makeClass(db, s.org.orgId, s.org.locId2, { startsAt: addHours(s.startsAt, 0.25) }), memberId: busy, locId: s.org.locId2 }); // overlaps
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    const by = await recipients(c.id);
    expect(by.get(free)?.status).toBe("eligible");
    expect(by.get(busy)).toMatchObject({ status: "excluded", exclusion_reason: "schedule_conflict" });
  });
});

describe("waves: if the first group does not take it, the next-best group is invited until it is too late", () => {
  async function waveSetup(startsInHours = 6) {
    const s = await freedSpot({ slotRegulars: 7, startsInHours });
    await setFreed(s.org.orgId, { autoSend: true });
    await run(s.org);
    const [c] = await freedCampaigns(s.org.orgId);
    return { s, c };
  }
  const queuedAt = (campaignId: string) =>
    db.query<{ wave: number; scheduled_for: Date; status: string; suppression_reason: string | null }>(
      `select (cr.explanation->>'wave')::int as wave, n.scheduled_for, n.status, n.suppression_reason
         from notifications n join campaign_recipients cr on cr.notification_id = n.id where n.campaign_id = $1 order by wave, n.scheduled_for`, [campaignId]).then((r) => r.rows);

  it("splits the ranked members into groups and schedules each group after the previous one", async () => {
    const { c } = await waveSetup();
    const rows = await queuedAt(c.id);
    expect(rows).toHaveLength(6); // one open spot: up to 6 invitations in total
    const byWave = (w: number) => rows.filter((r) => r.wave === w);
    expect(byWave(1)).toHaveLength(3);
    expect(byWave(2)).toHaveLength(3);
    expect(byWave(1).every((r) => r.scheduled_for.getTime() === NOW.getTime())).toBe(true);
    expect(byWave(2).every((r) => r.scheduled_for.getTime() === addHours(NOW, 20 / 60).getTime())).toBe(true);
  });

  it("sends only the first group now; the next group goes out later if the spot is still open", async () => {
    const { s, c } = await waveSetup();
    const providers = createMockProviders();
    await processCampaignQueue(db, { organizationId: s.org.orgId, now: NOW, providers });
    expect((await queuedAt(c.id)).filter((r) => r.status === "sent")).toHaveLength(3);
    expect((await queuedAt(c.id)).filter((r) => r.status === "queued")).toHaveLength(3);

    await processCampaignQueue(db, { organizationId: s.org.orgId, now: addHours(NOW, 21 / 60), providers }); // nobody booked
    const rows = await queuedAt(c.id);
    expect(rows.filter((r) => r.status === "sent")).toHaveLength(6);
    expect(rows.filter((r) => r.wave === 2).every((r) => r.status === "sent")).toBe(true);
  });

  it("does not invite the next group once somebody has taken the spot", async () => {
    const { s, c } = await waveSetup();
    const providers = createMockProviders();
    await processCampaignQueue(db, { organizationId: s.org.orgId, now: NOW, providers });
    const first = await one<{ member_id: string }>("select member_id from campaign_recipients where campaign_id = $1 and (explanation->>'wave')::int = 1 limit 1", [c.id]);
    await book(db, { orgId: s.org.orgId, classId: s.classId, memberId: first.member_id, locId: s.org.locId }); // a member of the FIRST group books
    await processCampaignQueue(db, { organizationId: s.org.orgId, now: addHours(NOW, 21 / 60), providers });
    const rows = await queuedAt(c.id);
    expect(rows.filter((r) => r.status === "sent")).toHaveLength(3);
    expect(rows.filter((r) => r.wave === 2).every((r) => r.status === "suppressed" && r.suppression_reason === "class_full")).toBe(true);
  });

  it("shortens the gap between groups when little time is left, so more people get a chance before the cutoff", async () => {
    const { c } = await waveSetup(2.5); // 2 h minimum notice: 30 minutes left, 2 waves => 15 minutes apart, not 20
    const rows = await queuedAt(c.id);
    const w2 = rows.filter((r) => r.wave === 2);
    expect(w2).toHaveLength(3);
    expect(w2.every((r) => r.scheduled_for.getTime() === addHours(NOW, 15 / 60).getTime())).toBe(true);
  });

  it("does not invite anyone whose turn would come after it is too late to book", async () => {
    const { c } = await waveSetup(2.05); // 3 minutes until the cutoff: the second group (5 minutes later) is too late
    const rows = await queuedAt(c.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.wave === 1)).toBe(true);
    const late = (await db.query<{ exclusion_reason: string }>("select exclusion_reason from campaign_recipients where campaign_id = $1 and status = 'excluded' and exclusion_reason = 'no_time_left'", [c.id])).rows;
    expect(late).toHaveLength(3);
  });
});

describe("automatic sending is an administrator's explicit choice", () => {
  it("is OFF by default: the offer waits for approval", async () => {
    const s = await freedSpot();
    const r = await run(s.org);
    expect(r.autoSent).toBe(0);
    expect((await freedCampaigns(s.org.orgId))[0].status).toBe("pending_approval");
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id = $1", [s.org.orgId])).n).toBe(0);
  });

  it("when switched on, queues the offer, publishes a 2x promotion for invitees only, and delivery still goes through the checks (mock provider)", async () => {
    const s = await freedSpot({ slotRegulars: 2 });
    await setFreed(s.org.orgId, { autoSend: true });
    const r = await run(s.org);
    expect(r).toMatchObject({ drafted: 1, autoSent: 1 });
    const [c] = await freedCampaigns(s.org.orgId);
    expect(c.status).toBe("running");

    const promo = await one<{ multiplier: number; class_selector: { class_ids: string[] }; member_eligibility: { campaign_recipients?: boolean } }>(
      "select multiplier, class_selector, member_eligibility from promotions where campaign_id = $1", [c.id]);
    expect(promo).toMatchObject({ multiplier: 2, class_selector: { class_ids: [s.classId] }, member_eligibility: { campaign_recipients: true } });

    const queued = (await db.query<{ member_id: string }>("select member_id from notifications where campaign_id = $1 and status = 'queued'", [c.id])).rows.map((x) => x.member_id);
    expect(queued.sort()).toEqual([...s.slotRegulars].sort());
    expect(queued).not.toContain(s.canceler);

    await processCampaignQueue(db, { organizationId: s.org.orgId, now: NOW, providers: createMockProviders() });
    expect((await db.query("select 1 from notifications where campaign_id = $1 and status = 'sent'", [c.id])).rowCount).toBe(2);
    const audits = await db.query("select action from audit_logs where entity_id = $1 and action in ('campaign.auto_drafted', 'campaign.auto_approved', 'campaign.queued')", [c.id]);
    expect(audits.rowCount).toBe(3);
  });

  it("a spot filled by someone else before the message goes out suppresses the send (class full)", async () => {
    const s = await freedSpot({ slotRegulars: 2 });
    await setFreed(s.org.orgId, { autoSend: true });
    await run(s.org);
    await book(db, { orgId: s.org.orgId, classId: s.classId, memberId: await makeMember(db, s.org.orgId), locId: s.org.locId }); // booked on its own
    await processCampaignQueue(db, { organizationId: s.org.orgId, now: NOW, providers: createMockProviders() });
    const rows = (await db.query<{ status: string; suppression_reason: string | null }>("select status, suppression_reason from notifications where organization_id = $1", [s.org.orgId])).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.status === "suppressed" && x.suppression_reason === "class_full")).toBe(true);
  });

  it("an offer that cannot be sent (budget) stays approved for an administrator and is recorded", async () => {
    const s = await freedSpot({ slotRegulars: 2 });
    await setFreed(s.org.orgId, { autoSend: true });
    await db.query("insert into campaign_budgets (organization_id, month, budget_cents) values ($1, date_trunc('month', $2::timestamptz)::date, 1)", [s.org.orgId, NOW.toISOString()]);
    const r = await run(s.org);
    expect(r.autoSent).toBe(0);
    expect((await freedCampaigns(s.org.orgId))[0].status).toBe("approved");
    expect((await one<{ n: number }>("select count(*)::int n from notifications where organization_id = $1", [s.org.orgId])).n).toBe(0);
    expect((await db.query("select 1 from audit_logs where organization_id = $1 and action = 'campaign.auto_send_blocked'", [s.org.orgId])).rowCount).toBe(1);
  });
});

describe("scheduler wiring", () => {
  it("evaluate_freed_spots is a registered job that runs every 5 minutes", () => {
    expect(DEFAULT_SCHEDULE.evaluate_freed_spots).toBe(5);
    expect(typeof JOB_HANDLERS.evaluate_freed_spots).toBe("function");
  });
});

describe("demonstration tool: simulate a late cancellation", () => {
  it("cancels one booked member late, and the scheduler then drafts the offer; refused on a real organization", async () => {
    const s = await freedSpot({ slotRegulars: 2 });
    // a class with a free spot that has NOT been canceled yet: book the canceler's spot back as confirmed
    await db.query("update reservations set status = 'confirmed', canceled_at = null where id = $1", [s.reservationId]);
    await db.query("update organizations set is_demo = false where id = $1", [s.org.orgId]);
    await expect(simulateLateCancellation(db, { organizationId: s.org.orgId, classId: s.classId, now: NOW })).rejects.toThrow(/only available for demonstration/i);

    await db.query("update organizations set is_demo = true where id = $1", [s.org.orgId]);
    const r = await simulateLateCancellation(db, { organizationId: s.org.orgId, classId: s.classId, now: NOW });
    const row = await one<{ status: string; canceled_at: Date | null }>("select status, canceled_at from reservations where id = $1", [r.reservationId]);
    expect(row.status).toBe("late_canceled");
    expect(row.canceled_at).not.toBeNull();
    expect((await run(s.org)).drafted).toBe(1);
  });
});
