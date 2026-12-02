import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { book, makeClass, makeClassType, makeMember, makeOrg, makeUser, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { addHours } from "@/lib/time";
import { createMockProviders } from "@/modules/notifications/providers";
import { enrollReservationInPromotions } from "@/modules/loyalty/service";
import { evaluateQuietClasses, getCampaign } from "@/modules/campaigns/service";
import {
  approveCampaignCommand, buildRecipientsCommand, campaignInScope, cancelCampaignCommand, createCampaignCommand, parseLocalDateTime,
  pauseCampaignCommand, queueCampaignCommand, resumeCampaignCommand, runDeliveryCommand, submitForApprovalCommand, type StaffPrincipal,
} from "@/modules/campaigns/commands";
import {
  describeEstimate, listAutoDrafts, listCampaigns, loadCampaignDetail, loadMessages, loadRecipients, loadTemplatePreviews, triggerLabel,
} from "@/modules/campaigns/admin-queries";
import { loadClassFacts } from "@/modules/campaigns/context";
import { EXCLUSION_LABELS, explainExclusion, explainSuppression } from "@/modules/campaigns/labels";
import { newCampaignSchema, WIN_BACK_PRESETS } from "@/modules/campaigns/schemas";
import { loadFooterInputs } from "@/modules/settings/templates";
import * as actions from "@/app/(dashboard)/dashboard/campaigns/actions";

let db: Database;
/** Who the mocked session belongs to for the server-action tests (null = signed out). */
let acting: StaffPrincipal | null = null;

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/database", async (orig) => ({ ...(await orig<typeof import("@/lib/database")>()), getDb: async () => db }));
vi.mock("@/lib/auth/session", async () => {
  const { hasPermission, PermissionError } = await import("@/lib/auth/permissions");
  return {
    getStaffSession: async () => null,
    assertStaff: async (permission: Parameters<typeof hasPermission>[1]) => {
      if (!acting || !hasPermission(acting.role, permission)) throw new PermissionError(permission);
      return { kind: "staff" as const, userId: acting.userId, orgId: acting.orgId, role: acting.role, locationIds: acting.locationIds ?? [], email: "x@test.test", name: "Test", orgName: "Test", isDemoUser: false };
    },
  };
});

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const all = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const rejects = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

interface World {
  org: TestOrg;
  classId: string;
  owner: StaffPrincipal;
  admin: StaffPrincipal;
  manager: StaffPrincipal; // studio manager restricted to studio A
  analyst: StaffPrincipal;
  frontDesk: StaffPrincipal;
}

async function setConsent(orgId: string, memberId: string) {
  await db.query(
    `insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'email','promotional','opted_in')
     on conflict (organization_id, member_id, channel, category) do update set status = 'opted_in'`, [orgId, memberId]);
}
async function goodMember(org: TestOrg, over: Parameters<typeof makeMember>[2] = {}) {
  const id = await makeMember(db, org.orgId, { locId: org.locId, ...over });
  await setConsent(org.orgId, id);
  await db.query(
    "insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, status) values ($1,$2,'test',$3,'unlimited','active')", [org.orgId, id, `ms-${randomUUID()}`]);
  return id;
}

/** Fresh org with a quiet upcoming class (2/10 reserved), a verified schedule link, staff of every role and a few eligible members. */
async function world(opts: { eligible?: number } = {}): Promise<World> {
  const org = await makeOrg(db);
  await db.query("update organization_settings set branding = branding || $2::jsonb where organization_id = $1", [org.orgId, JSON.stringify({ scheduleUrl: "https://www.oakcliffpilates.com/schedule" })]);
  const classType = await makeClassType(db, org.orgId, "Signature Reformer");
  const classId = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20), capacity: 10, classTypeId: classType });
  // two members of this studio already hold a spot: they are explained exclusions, never recipients
  for (let i = 0; i < 2; i++) await book(db, { orgId: org.orgId, classId, memberId: await goodMember(org), locId: org.locId });
  for (let i = 0; i < (opts.eligible ?? 3); i++) await goodMember(org);
  const adminUser = await makeUser(db, org.orgId, "org_admin");
  return {
    org, classId,
    owner: { orgId: org.orgId, userId: org.users.owner, role: "owner" },
    admin: { orgId: org.orgId, userId: adminUser, role: "org_admin" },
    manager: { orgId: org.orgId, userId: org.users.manager, role: "studio_manager", locationIds: [org.locId] },
    analyst: { orgId: org.orgId, userId: org.users.analyst, role: "analyst" },
    frontDesk: { orgId: org.orgId, userId: org.users.frontDeskA, role: "front_desk", locationIds: [org.locId] },
  };
}

const quietInput = (w: World, over: Record<string, unknown> = {}) => ({
  name: "Fill Thursday reformer", objective: "quiet_class", locationIds: [], channels: ["email"], holdoutPct: 0, targetClassId: w.classId,
  bonusMultiplier: 2, assumedAttendancePct: 20, ...over,
});
const winBackInput = (over: Record<string, unknown> = {}) => ({
  name: "Win back 14 to 30", objective: "win_back", locationIds: [], channels: ["email"], holdoutPct: 10, winBackTrigger: "days_14_30", ...over,
});

async function approvedCampaign(w: World, over: Record<string, unknown> = {}) {
  const { id } = await createCampaignCommand(db, w.manager, quietInput(w, over), NOW);
  await buildRecipientsCommand(db, w.manager, id, NOW);
  await submitForApprovalCommand(db, w.manager, id);
  await approveCampaignCommand(db, w.owner, id);
  return id;
}

describe("creating a campaign", () => {
  it("creates a DRAFT quiet-class campaign with its rules snapshot, studio, incentive and an audit record", async () => {
    const w = await world();
    const { id } = await createCampaignCommand(db, w.manager, quietInput(w, { holdoutPct: 15 }), NOW);
    const c = (await getCampaign(db, w.org.orgId, id))!;
    expect(c).toMatchObject({ status: "draft", objective: "quiet_class", target_class_id: w.classId, holdout_pct: 15, channels: ["email"], template_key: "quiet_class", rules_version: 1 });
    expect(c.location_ids).toEqual([w.org.locId]); // the class's own studio, not whatever the form sent
    expect(c.incentive).toMatchObject({ type: "bonus_stamps", multiplier: 2, expected_conversion_rate: 0.2 });
    expect((await one<{ created_by: string }>("select created_by from campaigns where id = $1", [id])).created_by).toBe(w.manager.userId);
    expect(await one("select 1 from campaign_rules where campaign_id = $1 and version = 1", [id])).toBeTruthy();
    const log = await one<{ actor_user_id: string; metadata: Record<string, unknown> }>("select actor_user_id, metadata from audit_logs where entity_id = $1 and action = 'campaign.created'", [id]);
    expect(log.actor_user_id).toBe(w.manager.userId);
    expect(log.metadata).toMatchObject({ objective: "quiet_class", holdout_pct: 15 });
  });

  it.each(Object.entries(WIN_BACK_PRESETS))("win-back preset %s stores exactly the rule the engine evaluates", async (key, preset) => {
    const w = await world({ eligible: 0 });
    const { id } = await createCampaignCommand(db, w.owner, winBackInput({ winBackTrigger: key }), NOW);
    const c = (await getCampaign(db, w.org.orgId, id))!;
    expect(c.trigger_rule).toEqual(preset.rule);
    expect(c.incentive).toEqual({}); // win-back offers no bonus multiplier
    expect(c.template_key).toBe("win_back");
    expect(triggerLabel(c.trigger_rule)).toBe(preset.label);
  });

  it("validates input: holdout range, channels, required class, multiplier bounds, program ceiling", async () => {
    const w = await world();
    for (const bad of [{ holdoutPct: 51 }, { holdoutPct: -1 }, { holdoutPct: 2.5 }, { channels: [] }, { channels: ["wallet"] }, { name: "ab" }, { targetClassId: undefined }, { bonusMultiplier: 1 }, { bonusMultiplier: undefined }, { assumedAttendancePct: 0 }, { objective: "referral" }, { objective: "custom" }])
      await rejects(createCampaignCommand(db, w.owner, quietInput(w, bad), NOW), "invalid_input");
    // the active program's ceiling is 2x, so promising 3x would be a promise the loyalty engine would not keep
    await expect(createCampaignCommand(db, w.owner, quietInput(w, { bonusMultiplier: 3 }), NOW)).rejects.toMatchObject({ code: "invalid_input", message: expect.stringContaining("caps stamp multipliers at 2x") });
    await rejects(createCampaignCommand(db, w.owner, winBackInput({ winBackTrigger: undefined }), NOW), "invalid_input");
    expect(await all("select 1 from campaigns where organization_id = $1", [w.org.orgId])).toHaveLength(0);
    expect(newCampaignSchema.safeParse(quietInput(w)).success).toBe(true);
  });

  it("refuses classes that are not this organization's, not upcoming, or already have a live campaign", async () => {
    const w = await world();
    const other = await world();
    await expect(createCampaignCommand(db, w.owner, quietInput(w, { targetClassId: other.classId }), NOW)).rejects.toMatchObject({ code: "not_found" });
    const past = await makeClass(db, w.org.orgId, w.org.locId, { startsAt: addHours(NOW, -5), status: "completed" });
    await rejects(createCampaignCommand(db, w.owner, quietInput(w, { targetClassId: past }), NOW), "invalid_input");
    const canceledClass = await makeClass(db, w.org.orgId, w.org.locId, { startsAt: addHours(NOW, 30), status: "canceled" });
    await rejects(createCampaignCommand(db, w.owner, quietInput(w, { targetClassId: canceledClass }), NOW), "invalid_input");

    const first = await createCampaignCommand(db, w.owner, quietInput(w), NOW);
    await rejects(createCampaignCommand(db, w.owner, quietInput(w, { name: "Second try" }), NOW), "duplicate");
    await cancelCampaignCommand(db, w.owner, first.id);
    await expect(createCampaignCommand(db, w.owner, quietInput(w, { name: "After cancel" }), NOW)).resolves.toBeTruthy(); // canceled campaigns free the class again
  });

  it("interprets the scheduled time in the ORGANIZATION's timezone and rejects past or too-late times", async () => {
    const w = await world();
    // 2026-03-12 is after the US daylight-saving change: Chicago = UTC-5
    expect(parseLocalDateTime("2026-03-12T09:00", "America/Chicago").toISOString()).toBe("2026-03-12T14:00:00.000Z");
    expect(parseLocalDateTime("2026-01-12T09:00", "America/Chicago").toISOString()).toBe("2026-01-12T15:00:00.000Z");
    const { id } = await createCampaignCommand(db, w.owner, quietInput(w, { scheduledAt: "2026-03-12T04:00" }), NOW); // 09:00Z; the class starts 12:00Z and messages stop 3 h before it, so 09:00Z is the latest allowed
    expect((await getCampaign(db, w.org.orgId, id))!.scheduled_at?.toISOString()).toBe("2026-03-12T09:00:00.000Z");
    const w2 = await world();
    await rejects(createCampaignCommand(db, w2.owner, quietInput(w2, { scheduledAt: "2026-03-10T09:00" }), NOW), "invalid_input"); // past
    await rejects(createCampaignCommand(db, w2.owner, quietInput(w2, { scheduledAt: "2026-03-12T10:00" }), NOW), "invalid_input"); // inside the no-message window before class start
    await rejects(createCampaignCommand(db, w2.owner, quietInput(w2, { scheduledAt: "tomorrow-ish" }), NOW), "invalid_input");
  });

  it("is permission gated and studio-scoped", async () => {
    const w = await world();
    await rejects(createCampaignCommand(db, w.analyst, quietInput(w), NOW), "forbidden");
    await rejects(createCampaignCommand(db, w.frontDesk, quietInput(w), NOW), "forbidden");
    // a manager restricted to studio A cannot target a class at studio B
    const classB = await makeClass(db, w.org.orgId, w.org.locId2, { startsAt: addHours(NOW, 22), capacity: 10 });
    await rejects(createCampaignCommand(db, w.manager, quietInput(w, { targetClassId: classB }), NOW), "out_of_scope");
    await expect(createCampaignCommand(db, w.owner, quietInput(w, { targetClassId: classB }), NOW)).resolves.toBeTruthy();
    // win-back: a scoped manager defaults to their own studios and cannot pick others
    const mine = await createCampaignCommand(db, w.manager, winBackInput(), NOW);
    expect((await getCampaign(db, w.org.orgId, mine.id))!.location_ids).toEqual([w.org.locId]);
    await rejects(createCampaignCommand(db, w.manager, winBackInput({ locationIds: [w.org.locId2] }), NOW), "out_of_scope");
    await rejects(createCampaignCommand(db, w.owner, winBackInput({ locationIds: [randomUUID()] }), NOW), "invalid_input");
    const otherOrg = await world();
    await rejects(createCampaignCommand(db, w.owner, winBackInput({ locationIds: [otherOrg.org.locId] }), NOW), "invalid_input");
    const allStudios = await createCampaignCommand(db, w.owner, winBackInput({ name: "All studios" }), NOW);
    expect((await getCampaign(db, w.org.orgId, allStudios.id))!.location_ids).toEqual([]);
    expect(campaignInScope(w.manager, { location_ids: [] })).toBe(false);
    expect(campaignInScope(w.manager, { location_ids: [w.org.locId] })).toBe(true);
    expect(campaignInScope(w.owner, { location_ids: [] })).toBe(true);
  });
});

describe("lifecycle and approval", () => {
  it("walks draft -> pending approval -> approved -> running -> completed, each step permission-gated and audited", async () => {
    const w = await world();
    const { id } = await createCampaignCommand(db, w.manager, quietInput(w), NOW);
    await rejects(submitForApprovalCommand(db, w.manager, id), "no_recipients"); // nothing built yet
    const preview = await buildRecipientsCommand(db, w.manager, id, NOW);
    expect(preview.eligible).toBe(3);
    expect(preview.estimateNote).toMatch(/^ESTIMATE/);
    expect(await submitForApprovalCommand(db, w.manager, id)).toEqual({ eligible: 3 });
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("pending_approval");

    // approval is owner/administrator only: studio managers, analysts and front desk cannot approve
    for (const who of [w.manager, w.analyst, w.frontDesk]) await rejects(approveCampaignCommand(db, who, id), "forbidden");
    await rejects(queueCampaignCommand(db, w.manager, id, NOW), "not_approved");
    await approveCampaignCommand(db, w.admin, id);
    const approved = await one<{ status: string; approved_by: string; approved_at: Date }>("select status, approved_by, approved_at from campaigns where id = $1", [id]);
    expect(approved).toMatchObject({ status: "approved", approved_by: w.admin.userId });
    expect(approved.approved_at).toBeTruthy();

    expect(await queueCampaignCommand(db, w.manager, id, NOW)).toEqual({ queued: 3 });
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("running");
    const providers = createMockProviders();
    const delivered = await runDeliveryCommand(db, w.manager, { now: NOW, providers });
    expect(delivered.dispatched).toEqual({ sent: 3 });
    expect(delivered.completedCampaigns).toBe(1);
    expect(providers.email.sent).toHaveLength(3);
    expect(providers.email.sent[0].body).toMatch(/Unsubscribe: http/);
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("completed");

    const actions = (await all<{ action: string }>("select action from audit_logs where entity_id = $1 order by created_at, id", [id])).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["campaign.created", "campaign.recipients_built", "campaign.pending_approval", "campaign.approved", "campaign.queued", "campaign.running"]));
    expect((await one<{ n: number }>("select count(*)::int n from audit_logs where action = 'campaign.delivery_run' and organization_id = $1", [w.org.orgId])).n).toBe(1);
    // audit trail holds identifiers and counts only
    const text = JSON.stringify(await all("select metadata from audit_logs where organization_id = $1", [w.org.orgId]));
    expect(text).not.toMatch(/@example\.test|\+1214/);
  });

  it("messages queued during quiet hours are held, not dropped, and a delivery run reports what is still waiting", async () => {
    const w = await world();
    const night = new Date("2026-03-12T03:30:00Z"); // 22:30 in Dallas: inside the 21:00-08:00 quiet window
    const { id } = await createCampaignCommand(db, w.manager, quietInput(w), NOW);
    await buildRecipientsCommand(db, w.manager, id, night);
    await submitForApprovalCommand(db, w.manager, id);
    await approveCampaignCommand(db, w.owner, id);
    expect(await queueCampaignCommand(db, w.manager, id, night)).toEqual({ queued: 3 });
    const providers = createMockProviders();
    const run = await runDeliveryCommand(db, w.manager, { now: night, providers });
    expect(run.dispatched).toEqual({});
    expect(run.queuedRemaining).toBe(3);
    expect(run.nextDueAt?.toISOString()).toBe("2026-03-12T13:00:00.000Z"); // 08:00 Dallas
    expect(providers.email.sent).toHaveLength(0);
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("running");
  });

  it("an auto-drafted campaign cannot be approved before the recipients have been built and reviewed", async () => {
    const w = await world();
    const res = await evaluateQuietClasses(db, { organizationId: w.org.orgId, now: NOW });
    expect(res.drafted).toBe(1);
    const id = res.campaignIds[0];
    await rejects(approveCampaignCommand(db, w.owner, id), "no_recipients");
    await buildRecipientsCommand(db, w.manager, id, NOW);
    // auto-drafts keep the default 10% holdout, assigned by a hash of the campaign id: so eligible + holdout is what is fixed
    const approved = await approveCampaignCommand(db, w.owner, id);
    expect(approved.eligible).toBeGreaterThan(0);
    expect((await one<{ n: number }>("select count(*)::int n from campaign_recipients where campaign_id = $1 and status in ('eligible', 'holdout')", [id])).n).toBe(3);
    await rejects(approveCampaignCommand(db, w.owner, id), "invalid_transition"); // already approved
  });

  it("queueing creates the bonus-stamp promotion BEFORE messages exist, links it, and is idempotent", async () => {
    const w = await world();
    const id = await approvedCampaign(w);
    expect(await all("select 1 from promotions where organization_id = $1", [w.org.orgId])).toHaveLength(0); // nothing promised yet
    await queueCampaignCommand(db, w.manager, id, NOW);
    const promo = await one<{ id: string; status: string; multiplier: number; class_selector: { class_ids: string[] }; campaign_id: string; ends_at: Date; terms: string }>(
      "select id, status, multiplier, class_selector, campaign_id, ends_at, terms from promotions where organization_id = $1", [w.org.orgId]);
    expect(promo).toMatchObject({ status: "active", multiplier: 2, campaign_id: id, class_selector: { class_ids: [w.classId] } });
    expect(promo.terms).toContain("2x loyalty stamps");
    expect((await getCampaign(db, w.org.orgId, id))!.promotion_id).toBe(promo.id);
    // a repeat queue changes nothing: no duplicate promotion, no duplicate messages
    expect(await queueCampaignCommand(db, w.manager, id, NOW)).toEqual({ queued: 0 });
    expect(await all("select 1 from promotions where organization_id = $1", [w.org.orgId])).toHaveLength(1);
    expect(await all("select 1 from notifications where campaign_id = $1", [id])).toHaveLength(3);
  });

  it("a budget refusal leaves the promotion un-activated: no promise without a campaign", async () => {
    const w = await world();
    await db.query("insert into campaign_budgets (organization_id, month, budget_cents) values ($1, '2026-03-01', 1)", [w.org.orgId]);
    const id = await approvedCampaign(w, { assumedAttendancePct: 100 });
    await expect(queueCampaignCommand(db, w.manager, id, NOW)).rejects.toMatchObject({ code: "budget_exceeded" });
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("approved");
    expect(await all("select 1 from notifications where campaign_id = $1", [id])).toHaveLength(0);
    expect((await one<{ status: string }>("select status from promotions where campaign_id = $1", [id])).status).toBe("draft");
    // an administrator-approved exception lets it through, and the same promotion is reused
    await db.query("update campaign_budgets set exception_cents = 100000 where organization_id = $1", [w.org.orgId]);
    expect((await queueCampaignCommand(db, w.manager, id, NOW)).queued).toBe(3);
    expect(await all("select 1 from promotions where campaign_id = $1", [id])).toHaveLength(1);
    expect((await one<{ status: string }>("select status from promotions where campaign_id = $1", [id])).status).toBe("active");
  });

  it("pause stops delivery, resume continues it", async () => {
    const w = await world();
    const id = await approvedCampaign(w);
    await queueCampaignCommand(db, w.manager, id, NOW);
    await pauseCampaignCommand(db, w.manager, id);
    const providers = createMockProviders();
    expect((await runDeliveryCommand(db, w.manager, { now: NOW, providers })).dispatched).toEqual({});
    expect(providers.email.sent).toHaveLength(0);
    await rejects(resumeCampaignCommand(db, w.analyst, id), "forbidden");
    await resumeCampaignCommand(db, w.manager, id);
    expect((await runDeliveryCommand(db, w.manager, { now: NOW, providers })).dispatched).toEqual({ sent: 3 });
    await rejects(pauseCampaignCommand(db, w.manager, id), "invalid_transition"); // completed campaigns cannot be paused
  });

  it("cancelling stops NEW messages and closes the promotion, but never voids bonus stamps already promised", async () => {
    const w = await world();
    const id = await approvedCampaign(w);
    await queueCampaignCommand(db, w.manager, id, NOW);
    const promo = await one<{ id: string }>("select id from promotions where campaign_id = $1", [id]);
    // a member the campaign invited books after the promotion opened: their enrollment is a promise already made
    // (the bonus is offered only to messaged recipients, so a stranger would not be enrolled)
    const m = (await one<{ member_id: string }>("select member_id from campaign_recipients where campaign_id = $1 and status in ('queued', 'sent') limit 1", [id])).member_id;
    const res = await book(db, { orgId: w.org.orgId, classId: w.classId, memberId: m, locId: w.org.locId, bookedAt: addHours(NOW, 1) });
    expect(await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: w.org.orgId, reservationId: res, now: addHours(NOW, 2) }))).toBe(1);

    await rejects(cancelCampaignCommand(db, w.analyst, id), "forbidden");
    await cancelCampaignCommand(db, w.manager, id, "Class filled up");
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("canceled");
    expect((await one<{ stopped_reason: string }>("select stopped_reason from campaigns where id = $1", [id])).stopped_reason).toBe("Class filled up");
    expect((await all<{ status: string; suppression_reason: string }>("select status, suppression_reason from notifications where campaign_id = $1", [id])).every((n) => n.status === "suppressed" && n.suppression_reason === "campaign_canceled")).toBe(true);
    const providers = createMockProviders();
    expect((await runDeliveryCommand(db, w.manager, { now: NOW, providers })).dispatched).toEqual({});
    expect(providers.email.sent).toHaveLength(0);
    expect((await one<{ status: string }>("select status from promotions where id = $1", [promo.id])).status).toBe("canceled"); // no NEW bookings qualify
    expect(await all("select 1 from promotion_enrollments where promotion_id = $1", [promo.id])).toHaveLength(1); // promised stamps survive
    await rejects(cancelCampaignCommand(db, w.manager, id), "invalid_transition");
  });

  it("is tenant- and studio-isolated: other orgs and out-of-scope managers get 'not found'", async () => {
    const w = await world();
    const other = await world();
    const id = await approvedCampaign(w);
    for (const fn of [
      () => buildRecipientsCommand(db, other.owner, id, NOW), () => submitForApprovalCommand(db, other.owner, id), () => approveCampaignCommand(db, other.owner, id),
      () => queueCampaignCommand(db, other.owner, id, NOW), () => pauseCampaignCommand(db, other.owner, id), () => cancelCampaignCommand(db, other.owner, id),
    ]) await rejects(fn(), "not_found");
    await rejects(buildRecipientsCommand(db, w.owner, "not-a-uuid", NOW), "not_found");
    await rejects(buildRecipientsCommand(db, w.owner, randomUUID(), NOW), "not_found");
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("approved");

    // a manager restricted to studio B cannot touch a studio-A campaign
    const managerB: StaffPrincipal = { ...w.manager, locationIds: [w.org.locId2] };
    await rejects(cancelCampaignCommand(db, managerB, id), "not_found");
    // ...and an all-studio campaign needs unrestricted access
    const all1 = await createCampaignCommand(db, w.owner, winBackInput(), NOW);
    await rejects(cancelCampaignCommand(db, w.manager, all1.id), "not_found");
  });
});

describe("read models", () => {
  it("lists campaigns with per-campaign recipient and message counts, filters, and studio scoping", async () => {
    const w = await world();
    const id = await approvedCampaign(w);
    await queueCampaignCommand(db, w.manager, id, NOW);
    await runDeliveryCommand(db, w.manager, { now: NOW, providers: createMockProviders() });
    const draft = await createCampaignCommand(db, w.owner, winBackInput(), NOW);

    const list = await listCampaigns(db, w.org.orgId);
    const row = list.find((c) => c.id === id)!;
    expect(row).toMatchObject({ status: "completed", recipients: { eligible: 3, holdout: 0 }, messages: { sent: 3, suppressed: 0, failed: 0, queued: 0 }, autoDrafted: false });
    expect(row.recipients.excluded).toBeGreaterThan(0); // the 2 already-booked members are explained exclusions
    expect(list.find((c) => c.id === draft.id)).toMatchObject({ status: "draft", recipients: { eligible: 0 } });
    expect((await listCampaigns(db, w.org.orgId, { status: "draft" })).map((c) => c.id)).toEqual([draft.id]);
    expect((await listCampaigns(db, w.org.orgId, { objective: "quiet_class" })).map((c) => c.id)).toEqual([id]);
    expect((await listCampaigns(db, w.org.orgId, { locationScope: [w.org.locId] })).map((c) => c.id)).toEqual([id]); // the all-studio win-back is hidden from a scoped manager
    expect(await listCampaigns(db, w.org.orgId, { locationScope: [w.org.locId2] })).toEqual([]);
  });

  it("row-level security: another organization's staff see none of it (reads through the staff actor)", async () => {
    const w = await world();
    const other = await world();
    await createCampaignCommand(db, w.owner, quietInput(w), NOW);
    const otherOwner = (o: World) => ({ kind: "staff" as const, userId: o.org.users.owner });
    expect((await withActor(db, otherOwner(w), (tx) => listCampaigns(tx, w.org.orgId))).length).toBe(1);
    expect(await withActor(db, otherOwner(other), (tx) => listCampaigns(tx, w.org.orgId))).toEqual([]);
    expect(await withActor(db, otherOwner(other), (tx) => listCampaigns(tx, other.org.orgId))).toEqual([]);
    // front desk cannot read campaigns at all (least-privilege reads)
    expect(await withActor(db, { kind: "staff", userId: w.org.users.frontDeskA }, (tx) => listCampaigns(tx, w.org.orgId))).toEqual([]);
  });

  it("lists auto-drafted campaigns awaiting approval (and only those)", async () => {
    const w = await world();
    const manual = await createCampaignCommand(db, w.owner, quietInput(w, { name: "Manual" }), NOW);
    await buildRecipientsCommand(db, w.owner, manual.id, NOW);
    await submitForApprovalCommand(db, w.owner, manual.id);
    // the class already has a live campaign, so the scheduler skips it; use a second quiet class
    const class2 = await makeClass(db, w.org.orgId, w.org.locId, { startsAt: addHours(NOW, 21), capacity: 10 });
    await book(db, { orgId: w.org.orgId, classId: class2, memberId: await makeMember(db, w.org.orgId), locId: w.org.locId });
    const res = await evaluateQuietClasses(db, { organizationId: w.org.orgId, now: NOW });
    expect(res.drafted).toBe(1);
    const drafts = await listAutoDrafts(db, w.org.orgId);
    expect(drafts.map((d) => d.id)).toEqual(res.campaignIds);
    expect(drafts[0]).toMatchObject({ autoDrafted: true, status: "pending_approval", classId: class2, locationName: "Studio a" });
    expect(drafts[0].evaluatedHoursBefore).toBe(21);
    expect(await listAutoDrafts(db, w.org.orgId, [w.org.locId2])).toEqual([]);
    expect(await listAutoDrafts(db, randomUUID())).toEqual([]);
  });

  it("loads detail, recipients (explained, with ranking signals), messages and the cancel/suppression reasons", async () => {
    const w = await world({ eligible: 2 });
    const noConsent = await makeMember(db, w.org.orgId, { locId: w.org.locId, first: "Nora", email: "nora@example.test" });
    await db.query("insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, status) values ($1,$2,'test',$3,'unlimited','active')", [w.org.orgId, noConsent, `ms-${randomUUID()}`]);
    const id = await approvedCampaign(w);
    await queueCampaignCommand(db, w.manager, id, NOW);
    // one recipient withdraws consent after queueing: that message is suppressed with a plain reason
    const victim = (await one<{ member_id: string }>("select member_id from campaign_recipients where campaign_id = $1 and status = 'queued' limit 1", [id])).member_id;
    await db.query("update communication_preferences set status = 'opted_out' where member_id = $1 and channel = 'email'", [victim]);
    await runDeliveryCommand(db, w.manager, { now: NOW, providers: createMockProviders() });

    const d = (await loadCampaignDetail(db, w.org.orgId, id))!;
    expect(d.campaign.rules_version).toBe(1);
    expect(d.rulesHistory.map((r) => r.version)).toEqual([1]);
    expect(d.targetClass?.className).toBe("Signature Reformer");
    expect(d.recipients).toMatchObject({ eligible: 2, holdout: 0 });
    expect(d.messages).toMatchObject({ sent: 1, suppressed: 1 });
    expect(d.suppressionReasons).toEqual([{ reason: "no_promotional_consent", n: 1 }]);
    expect(explainSuppression("no_promotional_consent")).toMatch(/not opted in|Has not opted in/);
    expect(d.exclusionReasons.map((r) => r.reason)).toEqual(expect.arrayContaining(["already_booked_target", "no_promotional_consent"]));
    expect(d.promotion).toMatchObject({ status: "active", multiplier: 2 });
    expect(d.creatorName).toBe("Test studio_manager");
    expect(d.approverName).toBe("Test owner");
    expect(await loadCampaignDetail(db, randomUUID(), id)).toBeNull(); // another org's id finds nothing

    const named = await loadRecipients(db, w.org.orgId, id, { filter: "excluded", showNames: true, tz: "America/Chicago" });
    expect(named.total).toBe(named.rows.length);
    expect(named.rows.every((r) => r.status === "excluded" && r.exclusionReason && explainExclusion(r.exclusionReason).length > 0)).toBe(true);
    expect(named.rows.some((r) => r.displayName.startsWith("Nora"))).toBe(true);
    const anon = await loadRecipients(db, w.org.orgId, id, { filter: "excluded", showNames: false, tz: "America/Chicago" });
    expect(JSON.stringify(anon.rows)).not.toContain("Nora"); // analysts do not see member names
    expect(anon.rows[0].displayName).toMatch(/^Member ····[0-9a-f]{4}$/);
    const eligible = await loadRecipients(db, w.org.orgId, id, { filter: "eligible", showNames: true, tz: "America/Chicago" });
    expect(eligible.rows).toHaveLength(2);
    expect(eligible.rows[0].signals).toContain("preferred studio");
    expect(eligible.rows[0].relevance).toBeGreaterThanOrEqual(3);
    const otherOrg = await loadRecipients(db, randomUUID(), id, { filter: "all", showNames: true, tz: "America/Chicago" });
    expect(otherOrg.rows).toEqual([]);

    const msgs = await loadMessages(db, w.org.orgId, id, { showNames: false });
    expect(msgs.total).toBe(2);
    expect(msgs.rows.map((m) => m.status).sort()).toEqual(["sent", "suppressed"]);
    expect(msgs.rows.find((m) => m.status === "suppressed")?.suppressionReason).toBe("no_promotional_consent");
    expect(msgs.rows.every((m) => m.provider === "mock-email")).toBe(true); // visibly the mock provider
    expect(JSON.stringify(msgs.rows)).not.toContain("example.test");
  });

  it("renders the template preview per channel with SAMPLE member values, the class's real details and the compliance footer", async () => {
    const w = await world();
    const { id } = await createCampaignCommand(db, w.owner, quietInput(w, { channels: ["email", "sms"] }), NOW);
    const c = (await getCampaign(db, w.org.orgId, id))!;
    const facts = await loadClassFacts(db, w.org.orgId, w.classId);
    const footer = await loadFooterInputs(db, w.org.orgId);
    const previews = await loadTemplatePreviews(db, w.org.orgId, c, facts, footer, "America/Chicago");
    expect(previews.map((p) => p.channel)).toEqual(["email", "sms"]);
    const email = previews[0].preview;
    expect(email.ok).toBe(true);
    expect(email.subject).toContain("2x loyalty stamps");
    expect(email.body).toContain("Hi Sample"); // SAMPLE first name
    expect(email.body).toContain("Signature Reformer"); // real class
    expect(email.body).toContain("https://sample.invalid/book"); // never a real link
    expect(email.body).toContain("Unsubscribe: ");
    expect(previews[1].preview.body).toContain("Reply STOP to opt out.");
    expect(previews.every((p) => p.builtin)).toBe(true); // no stored version yet: built-in text
  });

  it("describes estimates as ESTIMATES and explains no-bonus campaigns honestly", async () => {
    const w = await world();
    const { id } = await createCampaignCommand(db, w.owner, quietInput(w), NOW);
    const c = (await getCampaign(db, w.org.orgId, id))!;
    expect(describeEstimate(c, 3, 215)).toMatch(/^ESTIMATE, not a forecast.*20% of eligible recipients attend.*1 bonus stamp.*215¢/);
    const wb = (await getCampaign(db, w.org.orgId, (await createCampaignCommand(db, w.owner, winBackInput(), NOW)).id))!;
    expect(describeEstimate(wb, 3, 215)).toMatch(/no bonus stamps.*\$0/);
  });

  it("has a plain-English label for every exclusion reason the engine can produce", () => {
    const engineReasons = [
      "admin_excluded", "membership_unverified", "membership_frozen", "membership_inactive", "no_credits", "upcoming_booking", "already_booked_target", "canceled_this_class", "schedule_conflict", "no_time_left", "no_contact_address",
      "no_promotional_consent", "suppressed", "recently_contacted", "frequency_limit", "claimed_by_other_campaign", "no_suitable_class", "below_ranking_cutoff", "trigger_not_met",
    ];
    for (const r of engineReasons) expect(EXCLUSION_LABELS[r], r).toBeTruthy();
    expect(explainExclusion("something_new")).toBe("something new");
    expect(explainSuppression("no_verified_link")).toMatch(/never invented/);
  });
});

describe("server actions: permission gate, friendly errors and honest messages", () => {
  // The actions read the wall clock; fixtures live at the fixed NOW. Fake only Date so timers and I/O are unaffected.
  beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
  afterAll(() => { vi.useRealTimers(); });
  const redirectedTo = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { return String((e as { digest?: string }).digest ?? ""); }
    return "";
  };
  const asUser = (p: StaffPrincipal | null) => { acting = p; };

  it("createCampaignAction: creates a draft and redirects to it; invalid input comes back as field errors; the wrong role creates nothing", async () => {
    const w = await world();
    asUser(w.manager);
    const digest = await redirectedTo(actions.createCampaignAction(quietInput(w)));
    const created = await one<{ id: string; status: string }>("select id, status from campaigns where organization_id = $1", [w.org.orgId]);
    expect(created.status).toBe("draft");
    expect(digest).toContain(`/dashboard/campaigns/${created.id}`);

    const bad = await actions.createCampaignAction(quietInput(w, { name: "Another", holdoutPct: 80 }));
    expect(bad).toMatchObject({ ok: false, fieldErrors: { holdoutPct: expect.stringContaining("50") } });
    asUser(w.analyst);
    expect(await actions.createCampaignAction(quietInput(w, { name: "By analyst" }))).toMatchObject({ ok: false, message: expect.stringContaining("do not have permission") });
    asUser(null);
    expect(await actions.createCampaignAction(quietInput(w, { name: "Signed out" }))).toMatchObject({ ok: false });
    expect(await all("select 1 from campaigns where organization_id = $1", [w.org.orgId])).toHaveLength(1);
  });

  it("approval is owner/administrator only, even if a studio manager calls the action directly", async () => {
    const w = await world();
    asUser(w.manager);
    const { id } = await createCampaignCommand(db, w.manager, quietInput(w), NOW);
    const built = await actions.buildRecipientsAction(id);
    expect(built.ok).toBe(true);
    expect(built.message).toMatch(/3 eligible/);
    expect(built.details?.join(" ")).toMatch(/ESTIMATE: delivery .* bonus-stamp reward/);
    expect(built.details?.join(" ")).toMatch(/ESTIMATE, not a forecast/); // the engine's own note, verbatim
    expect(built.details?.join(" ")).toMatch(/excluded: Already booked into this class/); // exclusions in plain English
    expect((await actions.submitForApprovalAction(id)).ok).toBe(true);

    const refused = await actions.approveCampaignAction(id);
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("do not have permission") });
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("pending_approval");

    asUser(w.owner);
    expect((await actions.approveCampaignAction(id)).ok).toBe(true);
    expect((await getCampaign(db, w.org.orgId, id))!.status).toBe("approved");
    // an invalid id is a friendly failure, not a crash
    expect(await actions.approveCampaignAction("not-a-uuid")).toMatchObject({ ok: false });
  });

  it("queue, deliver, pause and cancel report what happened and say MOCK providers are used", async () => {
    const w = await world();
    const id = await approvedCampaign(w);
    asUser(w.manager);
    const queued = await actions.queueCampaignAction(id);
    expect(queued).toMatchObject({ ok: true, message: expect.stringContaining("Queued 3 message(s)") });
    expect(queued.details?.join(" ")).toContain("MOCK providers");
    expect(queued.details?.join(" ")).toMatch(/re-checked/);
    const again = await actions.queueCampaignAction(id);
    expect(again.message).toMatch(/Nothing new was queued/);

    const delivered = await actions.runDeliveryAction(id);
    expect(delivered.ok).toBe(true);
    expect(delivered.details?.join(" ")).toContain("MOCK providers");

    const w2 = await world();
    const id2 = await approvedCampaign(w2);
    asUser(w2.manager);
    await actions.queueCampaignAction(id2);
    expect((await actions.pauseCampaignAction(id2)).message).toMatch(/Paused/);
    expect((await actions.resumeCampaignAction(id2)).ok).toBe(true);
    const canceled = await actions.cancelCampaignAction(id2);
    expect(canceled.ok).toBe(true);
    expect(canceled.details?.join(" ")).toMatch(/does not void bonus stamps already promised/);
    // nothing can be done to a finished campaign: a clear failure, not an exception
    expect(await actions.pauseCampaignAction(id2)).toMatchObject({ ok: false, message: expect.stringContaining("Cannot move") });
    // another organization's staff cannot act on it
    asUser(w.owner);
    expect(await actions.cancelCampaignAction(id2)).toMatchObject({ ok: false, message: "Campaign not found" });
  });

  it("budget refusals reach the person in plain words", async () => {
    const w = await world();
    await db.query("insert into campaign_budgets (organization_id, month, budget_cents) values ($1, '2026-03-01', 1)", [w.org.orgId]);
    const { id } = await createCampaignCommand(db, w.manager, quietInput(w, { assumedAttendancePct: 100 }), NOW);
    await buildRecipientsCommand(db, w.manager, id, NOW);
    await submitForApprovalCommand(db, w.manager, id);
    await approveCampaignCommand(db, w.owner, id);
    asUser(w.manager);
    const res = await actions.queueCampaignAction(id);
    expect(res).toMatchObject({ ok: false, message: expect.stringContaining("Monthly campaign budget would be exceeded") });
  });
});
