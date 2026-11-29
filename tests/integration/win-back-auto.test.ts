import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { attend, makeClass, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { AUTO_WIN_BACK_PRESET, evaluateWinBack } from "@/modules/campaigns/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { DEFAULT_SCHEDULE } from "@/lib/jobs/queue";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const DAY = 24;

async function consent(orgId: string, memberId: string, status: string) {
  for (const channel of ["email", "sms"])
    await db.query(
      `insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,$3,'promotional',$4)
       on conflict (organization_id, member_id, channel, category) do update set status = excluded.status`, [orgId, memberId, channel, channel === "email" ? status : "unknown"]);
}

/** A weekly attender who last came `daysAgo` days ago (so the 7 to 14 day window applies). */
async function regular(org: TestOrg, opts: { daysAgo?: number; consent?: string } = {}) {
  const id = await makeMember(db, org.orgId, { locId: org.locId });
  await consent(org.orgId, id, opts.consent ?? "opted_in");
  await db.query(
    "insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, status) values ($1,$2,'test',$3,'unlimited','active')", [org.orgId, id, `ms-${id}`]);
  for (let w = 0; w < 8; w++) {
    const starts = addHours(NOW, -((opts.daysAgo ?? 10) * DAY + w * 7 * DAY));
    const c = await makeClass(db, org.orgId, org.locId, { startsAt: starts });
    await attend(db, { orgId: org.orgId, classId: c, memberId: id, locId: org.locId, occurredAt: starts });
  }
  return id;
}

/** An org with a verified schedule link and two open classes inside the next 72 hours. */
async function studio() {
  const org = await makeOrg(db);
  await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1",
    [org.orgId, JSON.stringify({ scheduleUrl: "https://www.oakcliffpilates.com/schedule" })]);
  await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 30), capacity: 10 });
  await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 54), capacity: 10 });
  return org;
}

const autoCampaigns = (orgId: string) =>
  db.query<{ id: string; status: string; created_by: string | null; trigger_rule: { auto_preset?: string } }>(
    "select id, status, created_by, trigger_rule from campaigns where organization_id = $1 and objective = 'win_back' order by created_at", [orgId]).then((r) => r.rows);

describe("automatic win-back (evaluate_win_back)", () => {
  it("drafts one campaign awaiting approval for members who just lapsed, pairs each with an open class, and sends nothing", async () => {
    const org = await studio();
    const lapsed = await regular(org, { daysAgo: 10 });
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });

    const r = await evaluateWinBack(db, { organizationId: org.orgId, now: NOW });
    expect(r).toMatchObject({ drafted: 1, superseded: 0 });
    const [c] = await autoCampaigns(org.orgId);
    expect(c).toMatchObject({ status: "pending_approval", created_by: null });
    expect(c.trigger_rule.auto_preset).toBe(AUTO_WIN_BACK_PRESET);
    expect((await db.query<{ name: string }>("select name from campaigns where id = $1", [c.id])).rows[0].name).toMatch(/^Win-back · [A-Z][a-z]{2} \d{1,2}$/);

    const row = (await db.query<{ status: string; target_class_id: string | null }>("select status, target_class_id from campaign_recipients where campaign_id = $1 and member_id = $2", [c.id, lapsed])).rows[0];
    expect(row.status).toMatch(/eligible|holdout/);
    expect(row.target_class_id).not.toBeNull();

    // nothing is sent or even queued from the scheduler
    expect((await db.query<{ n: number }>("select count(*)::int n from notifications where organization_id = $1", [org.orgId])).rows[0].n).toBe(0);
    const audits = await db.query("select 1 from audit_logs where organization_id = $1 and action = 'campaign.auto_drafted' and entity_id = $2", [org.orgId, c.id]);
    expect(audits.rowCount).toBe(1);
  });

  it("is idempotent within a day", async () => {
    const org = await studio();
    await regular(org);
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
    await evaluateWinBack(db, { organizationId: org.orgId, now: NOW });
    const again = await evaluateWinBack(db, { organizationId: org.orgId, now: addHours(NOW, 2) });
    expect(again).toMatchObject({ drafted: 0, superseded: 0 });
    expect(await autoCampaigns(org.orgId)).toHaveLength(1);
  });

  it("supersedes yesterday's unapproved draft instead of piling up stale lists", async () => {
    const org = await studio();
    await regular(org, { daysAgo: 10 });
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
    await evaluateWinBack(db, { organizationId: org.orgId, now: NOW });

    const tomorrow = addHours(NOW, 26);
    const r = await evaluateWinBack(db, { organizationId: org.orgId, now: tomorrow });
    expect(r).toMatchObject({ drafted: 1, superseded: 1 });
    const all = await autoCampaigns(org.orgId);
    expect(all.map((c) => c.status)).toEqual(["canceled", "pending_approval"]);
  });

  it("leaves nothing behind when no member is eligible", async () => {
    const org = await studio();
    await regular(org, { daysAgo: 2 }); // still attending: not lapsed
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
    const r = await evaluateWinBack(db, { organizationId: org.orgId, now: NOW });
    expect(r.drafted).toBe(0);
    expect(await autoCampaigns(org.orgId)).toHaveLength(0);
  });

  it("never includes a lapsed member who has not opted in to promotional messages", async () => {
    const org = await studio();
    const yes = await regular(org, { consent: "opted_in" });
    const no = await regular(org, { consent: "unknown" });
    await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
    await evaluateWinBack(db, { organizationId: org.orgId, now: NOW });
    const [c] = await autoCampaigns(org.orgId);
    const status = async (m: string) => (await db.query<{ status: string }>("select status from campaign_recipients where campaign_id = $1 and member_id = $2", [c.id, m])).rows[0]?.status;
    expect(await status(yes)).toMatch(/eligible|holdout/);
    expect(await status(no)).toBe("excluded");
  });

  it("is scoped to one organization", async () => {
    const a = await studio();
    const b = await studio();
    await regular(b);
    await evaluateMemberRisk(db, { organizationId: a.orgId, now: NOW });
    await evaluateMemberRisk(db, { organizationId: b.orgId, now: NOW });
    expect((await evaluateWinBack(db, { organizationId: a.orgId, now: NOW })).drafted).toBe(0);
    expect(await autoCampaigns(a.orgId)).toHaveLength(0);
    expect((await evaluateWinBack(db, { organizationId: b.orgId, now: NOW })).drafted).toBe(1);
  });

  it("is a registered daily scheduler job", () => {
    expect(DEFAULT_SCHEDULE.evaluate_win_back).toBe(1440);
    expect(typeof JOB_HANDLERS.evaluate_win_back).toBe("function");
  });
});
