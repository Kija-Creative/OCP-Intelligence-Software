import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { makeOrg, makeUser, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { DEFAULT_RETENTION_CONFIG, DEFAULT_MESSAGING_CONFIG } from "@/config/defaults";
import {
  budgetMonth, changedPaths, loadBudgetRow, loadSettings, setBudgetException, setMonthlyBudget, setPromotionalSending, updateSettingsSection, SettingsError, type SettingsPrincipal,
} from "@/modules/settings/service";
import { checkTemplate, createTemplateVersion, listTemplateGroups, renderPreview, setTemplateActive, loadFooterInputs } from "@/modules/settings/templates";
import { describeCadence, loadJobDashboard, loadFailedEvents, recurringSchedule, retryDeadJob, runSchedulerNow, toJobView } from "@/modules/settings/automation";
import { buildIntegrationBoard, loadConnectionRows, loadCredentialPresence, presence } from "@/modules/settings/integrations";
import { enqueueJob, claimJob, failJob, DEFAULT_SCHEDULE, type JobHandler, type JobType } from "@/lib/jobs/queue";
import { budgetStatus } from "@/modules/campaigns/service";
import { DEFAULT_TEMPLATES } from "@/modules/notifications/templates";
import { encryptJson } from "@/lib/security/crypto";
import * as settingsActions from "@/app/(dashboard)/dashboard/settings/actions";
import * as templateActions from "@/app/(dashboard)/dashboard/templates/actions";
import * as automationActions from "@/app/(dashboard)/dashboard/automations/actions";

let db: Database;
/** Who the mocked session belongs to for the server-action tests (null = signed out). */
let acting: (SettingsPrincipal & { locationIds?: string[] }) | null = null;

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

let A: TestOrg;
let B: TestOrg;
let ownerA: SettingsPrincipal;
let adminA: SettingsPrincipal;
let managerA: SettingsPrincipal;
let analystA: SettingsPrincipal;
let ownerB: SettingsPrincipal;

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);
  const adminUser = await makeUser(db, A.orgId, "org_admin");
  ownerA = { orgId: A.orgId, userId: A.users.owner, role: "owner" };
  adminA = { orgId: A.orgId, userId: adminUser, role: "org_admin" };
  managerA = { orgId: A.orgId, userId: A.users.manager, role: "studio_manager" };
  analystA = { orgId: A.orgId, userId: A.users.analyst, role: "analyst" };
  ownerB = { orgId: B.orgId, userId: B.users.owner, role: "owner" };
});
afterAll(async () => db.close());

const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const auditActions = async (orgId: string, prefix: string) =>
  (await rows<{ action: string; metadata: Record<string, unknown>; actor_user_id: string | null }>(
    "select action, metadata, actor_user_id from audit_logs where organization_id = $1 and action like $2 order by created_at", [orgId, `${prefix}%`]));
const rejects = (p: Promise<unknown>, code: SettingsError["code"]) => expect(p).rejects.toMatchObject({ code });

const validRetention = () => ({
  recentWindowDays: 28, baselineWindowDays: 28, minHistoryClasses: 3, newMemberDays: 28,
  weights: { recency: 0.4, cadenceDecline: 0.3, absoluteInactivity: 0.2, cancellations: 0.1 },
  upcomingBookingCredit: 25, declineFullAt: 0.6,
  thresholds: { declining: 25, atRisk: 60, inactiveDays: 30 }, gapRatio: { zeroAt: 1, fullAt: 4 },
});

describe("branding", () => {
  const valid = {
    name: "Test Studio", shortName: "TS", supportEmail: "help@teststudio.test", scheduleUrl: "https://teststudio.test/schedule",
    membershipUrl: "https://teststudio.test/join", termsUrl: "", primaryColor: "#112233", accentColor: "#aabbcc", inkColor: "#000000",
  };

  it("saves, merges over stored JSON (keys it does not own survive) and audits WHICH fields changed, not their values", async () => {
    await db.query("update organization_settings set branding = branding || '{\"logoUrl\": \"https://cdn.test/logo.png\"}'::jsonb where organization_id = $1", [A.orgId]);
    const res = await updateSettingsSection(db, ownerA, "branding", valid);
    expect(res.changed).toBe(true);
    expect(res.changedPaths).toEqual(expect.arrayContaining(["name", "shortName", "scheduleUrl", "primaryColor"]));
    const s = await loadSettings(db, A.orgId);
    expect(s.branding).toMatchObject({ name: "Test Studio", shortName: "TS", scheduleUrl: "https://teststudio.test/schedule", termsUrl: null, logoUrl: "https://cdn.test/logo.png" });
    const log = (await auditActions(A.orgId, "settings.branding"))[0];
    expect(log.actor_user_id).toBe(A.users.owner);
    expect(log.metadata.changed).toEqual(expect.arrayContaining(["name"]));
    expect(JSON.stringify(log.metadata)).not.toContain("teststudio.test");
  });

  it("saves, clears and preserves the logo reference (omitted = keep, empty = none)", async () => {
    await updateSettingsSection(db, ownerA, "branding", { ...valid, logoUrl: "/brand/ocp-logo.svg" });
    expect((await loadSettings(db, A.orgId)).branding.logoUrl).toBe("/brand/ocp-logo.svg");
    await updateSettingsSection(db, ownerA, "branding", { ...valid, name: "Test Studio 2" }); // no logoUrl sent
    expect((await loadSettings(db, A.orgId)).branding.logoUrl).toBe("/brand/ocp-logo.svg");
    await updateSettingsSection(db, ownerA, "branding", { ...valid, name: "Test Studio 2", logoUrl: "" });
    expect((await loadSettings(db, A.orgId)).branding.logoUrl).toBeNull();
    await expect(updateSettingsSection(db, ownerA, "branding", { ...valid, logoUrl: "javascript:alert(1)" })).rejects.toThrow();
    await updateSettingsSection(db, ownerA, "branding", { ...valid, logoUrl: "https://cdn.test/logo.png" }); // restore for later tests
  });

  it("an unchanged submission writes and audits nothing", async () => {
    const before = (await auditActions(A.orgId, "settings.branding")).length;
    const res = await updateSettingsSection(db, ownerA, "branding", valid);
    expect(res).toMatchObject({ changed: false, changedPaths: [] });
    expect((await auditActions(A.orgId, "settings.branding")).length).toBe(before);
  });

  it.each([
    ["http (not https)", { scheduleUrl: "http://teststudio.test/schedule" }],
    ["javascript: scheme", { membershipUrl: "javascript:alert(1)" }],
    ["credentials in the URL", { termsUrl: "https://user:pass@teststudio.test/t" }],
    ["not a URL", { scheduleUrl: "teststudio dot test" }],
    ["bad colour", { primaryColor: "green" }],
    ["bad email", { supportEmail: "not-an-email" }],
    ["empty name", { name: "  " }],
  ])("rejects %s", async (_label, over) => {
    await rejects(updateSettingsSection(db, ownerA, "branding", { ...valid, ...over }), "invalid");
  });
});

describe("retention configuration", () => {
  it("rejects weights that do not add up to 1 and thresholds that are not ordered", async () => {
    const bad = { ...validRetention(), weights: { recency: 0.5, cadenceDecline: 0.3, absoluteInactivity: 0.2, cancellations: 0.1 } };
    await expect(updateSettingsSection(db, ownerA, "retention", bad)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("add up to exactly 1") });
    await rejects(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), thresholds: { declining: 60, atRisk: 60, inactiveDays: 30 } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), thresholds: { declining: 70, atRisk: 60, inactiveDays: 30 } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), weights: { recency: 1.2, cadenceDecline: -0.1, absoluteInactivity: -0.05, cancellations: -0.05 } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), gapRatio: { zeroAt: 4, fullAt: 1 } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), recentWindowDays: 2.5 }), "invalid");
    expect((await loadSettings(db, A.orgId)).retention.version).toBe(DEFAULT_RETENTION_CONFIG.version); // nothing was written
  });

  it("bumps the version on every real change, not on a no-op, and keeps untouched keys", async () => {
    const r1 = await updateSettingsSection(db, ownerA, "retention", validRetention());
    expect(r1).toMatchObject({ changed: true, version: DEFAULT_RETENTION_CONFIG.version + 1 });
    expect(r1.changedPaths).toEqual(expect.arrayContaining(["weights.recency", "weights.absoluteInactivity"]));
    const same = await updateSettingsSection(db, ownerA, "retention", validRetention());
    expect(same).toMatchObject({ changed: false, version: DEFAULT_RETENTION_CONFIG.version + 1 });
    const r2 = await updateSettingsSection(db, ownerA, "retention", { ...validRetention(), thresholds: { declining: 30, atRisk: 65, inactiveDays: 30 } });
    expect(r2.version).toBe(DEFAULT_RETENTION_CONFIG.version + 2);
    const s = await loadSettings(db, A.orgId);
    expect(s.retention.version).toBe(DEFAULT_RETENTION_CONFIG.version + 2);
    expect(s.retention.weights.recency).toBe(0.4);
    const logs = await auditActions(A.orgId, "settings.retention");
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.metadata.version)).toEqual([2, 3]);
  });

  it("accepts weights that add up to 1 within rounding tolerance", async () => {
    const w = { recency: 0.45, cadenceDecline: 0.3, absoluteInactivity: 0.15, cancellations: 0.1 };
    await expect(updateSettingsSection(db, ownerA, "retention", { ...validRetention(), weights: w })).resolves.toMatchObject({ changed: true });
  });
});

describe("occupancy, messaging and cost configuration", () => {
  const occ = { lowOccupancyThreshold: 0.5, targetOccupancy: 0.75, evaluateHoursBefore: [24, 6], minNoticeHours: 3, minOpenSpots: 2, maxRecipientsPerClass: 20, bonusMultiplier: 2 };

  it("occupancy: thresholds are 0-1 and low cannot exceed target; hours list is bounded", async () => {
    await expect(updateSettingsSection(db, ownerA, "occupancy", occ)).resolves.toMatchObject({ changed: true });
    expect((await loadSettings(db, A.orgId)).occupancy).toMatchObject({ lowOccupancyThreshold: 0.5, evaluateHoursBefore: [24, 6], maxRecipientsPerClass: 20 });
    await rejects(updateSettingsSection(db, ownerA, "occupancy", { ...occ, lowOccupancyThreshold: 1.2 }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "occupancy", { ...occ, lowOccupancyThreshold: 0.9, targetOccupancy: 0.5 }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "occupancy", { ...occ, evaluateHoursBefore: [] }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "occupancy", { ...occ, evaluateHoursBefore: [24, Number.NaN] }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "occupancy", { ...occ, bonusMultiplier: 1 }), "invalid");
    expect((await auditActions(A.orgId, "settings.occupancy"))).toHaveLength(1);
  });

  const msg = {
    quietHours: { start: "20:30", end: "08:00" }, promotionalMaxPer24h: 1, promotionalMaxPer7d: 2, contactCooldownHours: 12,
    allowedLinkHosts: ["TestStudio.test", "arketa.com", "teststudio.test"],
    business: { name: "Test Studio", supportEmail: "help@teststudio.test", mailingAddress: "1 Main Street, Dallas, TX 75208" },
  };

  it("messaging: normalises hosts, keeps keys it does not own (campaign priorities) and validates formats", async () => {
    await expect(updateSettingsSection(db, ownerA, "messaging", msg)).resolves.toMatchObject({ changed: true });
    const s = await loadSettings(db, A.orgId);
    expect(s.messaging.allowedLinkHosts).toEqual(["teststudio.test", "arketa.com"]); // lower-cased, de-duplicated
    expect(s.messaging.quietHours).toEqual({ start: "20:30", end: "08:00" });
    expect(s.messaging.campaignPriority).toEqual(DEFAULT_MESSAGING_CONFIG.campaignPriority);
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, quietHours: { start: "25:00", end: "08:00" } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, quietHours: { start: "21:00", end: "21:00" } }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, allowedLinkHosts: ["https://teststudio.test/path"] }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, allowedLinkHosts: [] }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, promotionalMaxPer24h: 3, promotionalMaxPer7d: 2 }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "messaging", { ...msg, business: { ...msg.business, mailingAddress: "x" } }), "invalid");
  });

  it("costs are integer cents: decimals and negatives are refused", async () => {
    const costs = { smsUnitCostCents: 2, emailUnitCostCents: 0, rewardCosts: { gripSocksCostCents: 700, gripSocksRetailCents: 1800, guestPassOpportunityCents: 1500, complimentaryClassOpportunityCents: 1600 }, variableCostPerAttendanceCents: 450 };
    await expect(updateSettingsSection(db, ownerA, "costs", costs)).resolves.toMatchObject({ changed: true });
    expect((await loadSettings(db, A.orgId)).costs.smsUnitCostCents).toBe(2);
    await rejects(updateSettingsSection(db, ownerA, "costs", { ...costs, smsUnitCostCents: 1.5 }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "costs", { ...costs, emailUnitCostCents: -1 }), "invalid");
    await rejects(updateSettingsSection(db, ownerA, "costs", { ...costs, rewardCosts: { ...costs.rewardCosts, gripSocksCostCents: "700" } }), "invalid");
  });
});

describe("role gating and tenant isolation", () => {
  const retention = { ...validRetention(), minHistoryClasses: 4 };

  it.each([["studio manager", () => managerA], ["analyst", () => analystA]])("%s cannot change settings (permission check)", async (_n, who) => {
    await rejects(updateSettingsSection(db, who(), "retention", retention), "forbidden");
    await rejects(updateSettingsSection(db, who(), "branding", {}), "forbidden"); // refused before validation even runs
    await rejects(setMonthlyBudget(db, who(), { budgetCents: 100 }, NOW), "forbidden");
  });

  it("row-level security is a second, independent layer: a forged role claim still changes nothing", async () => {
    const forged: SettingsPrincipal = { ...managerA, role: "owner" }; // the database knows this user is a studio manager
    await rejects(updateSettingsSection(db, forged, "retention", retention), "forbidden");
    await rejects(setPromotionalSending(db, forged, { enabled: true }), "forbidden");
    await rejects(setMonthlyBudget(db, forged, { budgetCents: 100 }, NOW), "forbidden");
    expect((await loadSettings(db, A.orgId)).retention.minHistoryClasses).toBe(3);
    expect((await loadSettings(db, A.orgId)).promotionalSendingEnabled).toBe(false);
  });

  it("a user of org A can never write org B's settings, even by naming org B", async () => {
    const before = await loadSettings(db, B.orgId);
    const cross: SettingsPrincipal = { orgId: B.orgId, userId: A.users.owner, role: "owner" };
    await rejects(updateSettingsSection(db, cross, "retention", retention), "forbidden");
    await rejects(setMonthlyBudget(db, cross, { budgetCents: 12345 }, NOW), "forbidden");
    await rejects(createTemplateVersion(db, cross, { key: "quiet_class", channel: "sms", body: "Hi {{first_name}} {{booking_link}}" }), "forbidden");
    const after = await loadSettings(db, B.orgId);
    expect(after.retention).toEqual(before.retention);
    expect((await rows("select 1 from campaign_budgets where organization_id = $1", [B.orgId]))).toHaveLength(0);
    expect((await rows("select 1 from notification_templates where organization_id = $1", [B.orgId]))).toHaveLength(0);
    // and org B's own owner can
    await expect(updateSettingsSection(db, ownerB, "retention", retention)).resolves.toMatchObject({ changed: true });
    expect((await loadSettings(db, A.orgId)).retention.minHistoryClasses).toBe(3);
  });

  it("promotional_sending_enabled is OWNER-only, audited with before/after, and idempotent", async () => {
    await rejects(setPromotionalSending(db, adminA, { enabled: true }), "forbidden"); // administrators cannot flip it
    await rejects(setPromotionalSending(db, ownerA, { enabled: "yes" }), "invalid");
    expect(await setPromotionalSending(db, ownerA, { enabled: true })).toEqual({ changed: true, enabled: true });
    expect((await loadSettings(db, A.orgId)).promotionalSendingEnabled).toBe(true);
    expect(await setPromotionalSending(db, ownerA, { enabled: true })).toEqual({ changed: false, enabled: true });
    expect(await setPromotionalSending(db, ownerA, { enabled: false })).toEqual({ changed: true, enabled: false });
    const logs = await auditActions(A.orgId, "settings.promotional_sending");
    expect(logs.map((l) => l.metadata)).toEqual([{ from: false, to: true }, { from: true, to: false }]);
    expect((await loadSettings(db, B.orgId)).promotionalSendingEnabled).toBe(false);
  });
});

describe("monthly campaign budget and approved exception", () => {
  it("sets the budget idempotently per month and the campaigns engine honours it", async () => {
    expect((await loadBudgetRow(db, A.orgId, NOW)).budgetCents).toBeNull();
    await setMonthlyBudget(db, adminA, { budgetCents: 40_000 }, NOW);
    await setMonthlyBudget(db, adminA, { budgetCents: 50_000 }, NOW);
    expect(await rows("select 1 from campaign_budgets where organization_id = $1", [A.orgId])).toHaveLength(1);
    expect((await budgetStatus(db, A.orgId, NOW)).budgetCents).toBe(50_000);
    await rejects(setMonthlyBudget(db, adminA, { budgetCents: 1.5 }, NOW), "invalid");
    await rejects(setMonthlyBudget(db, adminA, { budgetCents: -5 }, NOW), "invalid");
    const logs = await auditActions(A.orgId, "settings.budget_updated");
    expect(logs.map((l) => l.metadata.to_cents)).toEqual([40_000, 50_000]);
  });

  it("an exception needs an existing budget and campaigns.approve, records who approved it and adds to the budget", async () => {
    await rejects(setBudgetException(db, ownerB, { exceptionCents: 1000 }, NOW), "conflict"); // org B has no budget this month
    await rejects(setBudgetException(db, managerA, { exceptionCents: 1000 }, NOW), "forbidden");
    await rejects(setBudgetException(db, analystA, { exceptionCents: 1000 }, NOW), "forbidden");
    await setBudgetException(db, adminA, { exceptionCents: 15_000 }, NOW);
    const row = await loadBudgetRow(db, A.orgId, NOW);
    expect(row).toMatchObject({ budgetCents: 50_000, exceptionCents: 15_000, exceptionApprovedBy: { id: adminA.userId } });
    expect((await budgetStatus(db, A.orgId, NOW)).budgetCents).toBe(65_000);
    // lowering the base budget keeps the exception and its approver
    await setMonthlyBudget(db, ownerA, { budgetCents: 30_000 }, NOW);
    expect(await loadBudgetRow(db, A.orgId, NOW)).toMatchObject({ budgetCents: 30_000, exceptionCents: 15_000, exceptionApprovedBy: { id: adminA.userId } });
    // withdrawing the exception clears the approver
    await setBudgetException(db, ownerA, { exceptionCents: 0 }, NOW);
    expect(await loadBudgetRow(db, A.orgId, NOW)).toMatchObject({ exceptionCents: 0, exceptionApprovedBy: null });
    expect((await auditActions(A.orgId, "settings.budget_exception")).map((l) => l.metadata.to_cents)).toEqual([15_000, 0]);
  });
});

describe("templates", () => {
  const smsBody = "Hi {{first_name}}, a spot is open in {{class_name}} at {{studio_name}}. {{booking_link}}";

  it("the built-in defaults are listed even before any version is stored", async () => {
    const groups = await listTemplateGroups(db, B.orgId);
    expect(groups.length).toBe(DEFAULT_TEMPLATES.length);
    expect(groups.every((g) => g.effective.builtin && g.versions.length === 0)).toBe(true);
  });

  it("creating a version inserts version+1 and keeps every old row", async () => {
    const v1 = await createTemplateVersion(db, ownerA, { key: "quiet_class", channel: "sms", body: smsBody });
    expect(v1).toMatchObject({ version: 1 });
    const v2 = await createTemplateVersion(db, adminA, { key: "quiet_class", channel: "sms", body: `${smsBody} See you soon.` });
    expect(v2.version).toBe(2);
    const stored = await rows<{ version: number; is_active: boolean; kind: string }>(
      "select version, is_active, kind from notification_templates where organization_id = $1 and key = 'quiet_class' and channel = 'sms' order by version", [A.orgId]);
    expect(stored).toEqual([{ version: 1, is_active: true, kind: "promotional" }, { version: 2, is_active: true, kind: "promotional" }]);
    const group = (await listTemplateGroups(db, A.orgId)).find((g) => g.key === "quiet_class" && g.channel === "sms")!;
    expect(group.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(group.effective).toMatchObject({ version: 2, builtin: false });
    // new version also records an audit entry (identifiers only)
    const logs = await auditActions(A.orgId, "template.version_created");
    expect(logs.map((l) => l.metadata.version)).toEqual([1, 2]);
    expect(JSON.stringify(logs)).not.toContain("See you soon");
  });

  it("the engine's lookup (latest ACTIVE version) follows deactivation, then falls back to the built-in text", async () => {
    const engine = async () => (await rows<{ version: number }>(
      "select version from notification_templates where organization_id = $1 and key = 'quiet_class' and channel = 'sms' and is_active order by version desc limit 1", [A.orgId]))[0]?.version ?? 0;
    expect(await engine()).toBe(2);
    const ids = await rows<{ id: string; version: number }>("select id, version from notification_templates where organization_id = $1 and key = 'quiet_class' and channel = 'sms' order by version desc", [A.orgId]);
    expect(await setTemplateActive(db, ownerA, { id: ids[0].id, active: false })).toEqual({ changed: true });
    expect(await engine()).toBe(1);
    expect(await setTemplateActive(db, ownerA, { id: ids[0].id, active: false })).toEqual({ changed: false });
    await setTemplateActive(db, ownerA, { id: ids[1].id, active: false });
    expect(await engine()).toBe(0); // dispatch then uses DEFAULT_TEMPLATES
    const group = (await listTemplateGroups(db, A.orgId)).find((g) => g.key === "quiet_class" && g.channel === "sms")!;
    expect(group.effective.builtin).toBe(true);
    await setTemplateActive(db, ownerA, { id: ids[0].id, active: true });
    expect(await engine()).toBe(2);
  });

  it("rejects unknown variables, variables the campaign sender does not supply, and channel-specific mistakes", async () => {
    await expect(createTemplateVersion(db, ownerA, { key: "win_back", channel: "sms", body: "Hi {{first_name}} {{nickname}} {{booking_link}}" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("{{nickname}}") });
    await expect(createTemplateVersion(db, ownerA, { key: "win_back", channel: "sms", body: "Hi {{first_name}}, claim your {{reward_name}} {{booking_link}}" })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("not supplied") });
    await rejects(createTemplateVersion(db, ownerA, { key: "win_back", channel: "sms", subject: "Subject on SMS", body: smsBody }), "invalid");
    await rejects(createTemplateVersion(db, ownerA, { key: "win_back", channel: "email", body: smsBody }), "invalid"); // email needs a subject
    await rejects(createTemplateVersion(db, ownerA, { key: "win_back", channel: "sms", body: "x".repeat(481) }), "invalid");
    await rejects(createTemplateVersion(db, ownerA, { key: "does_not_exist", channel: "sms", body: smsBody }), "not_found");
    await rejects(createTemplateVersion(db, ownerA, { key: "win_back", channel: "wallet", body: smsBody }), "invalid");
    expect(await rows("select 1 from notification_templates where organization_id = $1 and key = 'win_back'", [A.orgId])).toHaveLength(0);
  });

  it("is permission-gated and tenant-isolated", async () => {
    await rejects(createTemplateVersion(db, managerA, { key: "win_back", channel: "sms", body: smsBody }), "forbidden");
    const id = (await rows<{ id: string }>("select id from notification_templates where organization_id = $1 limit 1", [A.orgId]))[0].id;
    await rejects(setTemplateActive(db, managerA, { id, active: false }), "forbidden");
    await rejects(setTemplateActive(db, ownerB, { id, active: false }), "not_found"); // org A's row is invisible to org B
    await rejects(setTemplateActive(db, ownerA, { id: "not-a-uuid", active: false }), "invalid");
    await rejects(setTemplateActive(db, ownerA, { id: randomUUID(), active: false }), "not_found");
  });

  it("checkTemplate warns without blocking, and previews render SAMPLE values with the compliance footer", async () => {
    expect(checkTemplate({ channel: "sms", body: "Hello {{first_name}}, we miss you" })).toMatchObject({ ok: true, warnings: [expect.stringContaining("booking_link")] });
    const footer = await loadFooterInputs(db, A.orgId);
    const p = renderPreview("sms", { body: smsBody }, footer);
    expect(p.ok).toBe(true);
    expect(p.body).toContain("Hi Sample, a spot is open in Sample Reformer Class at Sample Studio. https://sample.invalid/book");
    expect(p.body).toContain("Reply STOP to opt out.");
    expect(p.smsSegments).toBe(1);
    const e = renderPreview("email", { subject: "{{bonus_text}} for you", body: "Hi {{first_name}} {{booking_link}}" }, footer);
    expect(e.subject).toBe("2x loyalty stamps for you");
    expect(e.body).toContain("Unsubscribe: https://sample.invalid/u/SAMPLE-TOKEN");
    expect(e.body).toContain(footer.mailingAddress);
    expect(renderPreview("sms", { body: "Hi {{mystery}}" }, footer)).toMatchObject({ ok: false });
  });
});

describe("automations", () => {
  const handlers = (): Partial<Record<JobType, JobHandler>> => {
    const h: Partial<Record<JobType, JobHandler>> = {};
    for (const t of Object.keys(DEFAULT_SCHEDULE) as JobType[])
      h[t] = async () => (t === "sync_members" ? { skipped: true, reason: "Live studio sync is not implemented in this build" } : { ok: true, processed: 3 });
    return h;
  };

  it("runs only the signed-in organization's jobs and reports SKIPPED jobs with their reason", async () => {
    const other = await enqueueJob(db, { organizationId: B.orgId, jobType: "expire_rewards", idempotencyKey: `other-${B.orgId}`, runAt: NOW });
    const report = await runSchedulerNow(db, adminA, { handlers: handlers(), now: () => NOW });
    expect(report.scheduled).toBe(Object.keys(DEFAULT_SCHEDULE).length);
    expect(report.ran).toBe(report.scheduled);
    expect(report.succeeded).toBe(report.scheduled);
    expect(report.skipped).toEqual(expect.arrayContaining([{ jobType: "sync_members", reason: "Live studio sync is not implemented in this build" }]));
    expect((await rows<{ status: string }>("select status from scheduled_jobs where id = $1", [other.id]))[0].status).toBe("queued"); // org B untouched
    expect((await rows("select 1 from scheduled_jobs where organization_id = $1", [A.orgId])).length).toBe(report.scheduled);
    // "Run now" is a manual action and must ALWAYS run, even in the same time bucket as an earlier run (the periodic cron
    // is what stays once-per-bucket). Handlers are idempotent, so repeating is harmless.
    expect((await runSchedulerNow(db, adminA, { handlers: handlers(), now: () => NOW })).scheduled).toBe(Object.keys(DEFAULT_SCHEDULE).length);
    const log = (await auditActions(A.orgId, "scheduler.run_now"))[0];
    expect(log.metadata).toMatchObject({ ran: report.ran, skipped: 1 });
  });

  it("is gated by settings.manage", async () => {
    await rejects(runSchedulerNow(db, managerA, { handlers: handlers(), now: () => NOW }), "forbidden");
    await rejects(runSchedulerNow(db, analystA, { handlers: handlers(), now: () => NOW }), "forbidden");
    await rejects(retryDeadJob(db, managerA, randomUUID()), "forbidden");
  });

  it("the dashboard shows latest-per-type with skipped jobs as SKIPPED (never as success)", async () => {
    const dash = await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => loadJobDashboard(tx, A.orgId));
    expect(dash.latest.get("sync_members")).toMatchObject({ status: "skipped", skipReason: "Live studio sync is not implemented in this build" });
    expect(dash.latest.get("expire_rewards")).toMatchObject({ status: "succeeded", skipReason: null });
    expect(dash.latest.get("expire_rewards")?.resultSummary).toContain("processed: 3");
    expect(dash.recent.length).toBeGreaterThan(0);
    // tenant isolation: org B's queued job is not part of org A's dashboard
    expect(dash.recent.every((j) => j.id !== undefined)).toBe(true);
    const dashB = await withActor(db, { kind: "staff", userId: B.users.owner }, (tx) => loadJobDashboard(tx, B.orgId));
    expect(dashB.recent.map((j) => j.jobType)).toEqual(["expire_rewards"]);
    expect(dashB.recent[0].status).toBe("queued");
    // org A's owner cannot read org B's jobs through row-level security even when asking for them
    const crossRead = await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => loadJobDashboard(tx, B.orgId));
    expect(crossRead.recent).toEqual([]);
  });

  it("toJobView distinguishes retrying, dead and skipped jobs", () => {
    const base = { id: "x", job_type: "sync_members" as JobType, attempts: 0, max_attempts: 5, duration_ms: null, last_error: null, correlation_id: "c", run_at: NOW, started_at: null, finished_at: null, created_at: NOW, result: null };
    expect(toJobView({ ...base, status: "queued" }).status).toBe("queued");
    expect(toJobView({ ...base, status: "queued", attempts: 2, last_error: "boom" }).status).toBe("retrying");
    expect(toJobView({ ...base, status: "dead", attempts: 5 }).status).toBe("dead");
    expect(toJobView({ ...base, status: "succeeded", result: { skipped: true } })).toMatchObject({ status: "skipped", skipReason: "Reported as skipped" });
    expect(toJobView({ ...base, status: "succeeded", result: { skipped: false, ok: 1 } }).status).toBe("succeeded");
  });

  it("dead jobs land in failed_events and can be retried only by their own organization", async () => {
    const q = await enqueueJob(db, { organizationId: A.orgId, jobType: "update_wallet_passes", idempotencyKey: `dead-${A.orgId}`, runAt: NOW, maxAttempts: 1 });
    const job = (await claimJob(db, { workerId: "w", now: NOW, jobTypes: ["update_wallet_passes"], organizationId: A.orgId }))!;
    expect(await failJob(db, job, new Error("provider exploded"), NOW)).toBe("dead");

    const failed = await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => loadFailedEvents(tx, A.orgId));
    expect(failed[0]).toMatchObject({ eventType: "update_wallet_passes", error: "provider exploded", status: "dead", jobId: q.id });
    expect(Object.keys(failed[0])).not.toContain("payload"); // payloads may hold personal data
    // a studio manager cannot read the dead-letter table (owner / administrator only)
    expect(await withActor(db, { kind: "staff", userId: A.users.manager }, (tx) => loadFailedEvents(tx, A.orgId))).toEqual([]);

    await rejects(retryDeadJob(db, ownerB, q.id!), "not_found"); // another tenant cannot see it
    expect((await rows<{ status: string }>("select status from scheduled_jobs where id = $1", [q.id]))[0].status).toBe("dead");
    expect(await retryDeadJob(db, adminA, q.id!, NOW)).toEqual({ retried: true });
    const row = (await rows<{ status: string; attempts: number }>("select status, attempts from scheduled_jobs where id = $1", [q.id]))[0];
    expect(row).toEqual({ status: "queued", attempts: 0 });
    expect(await retryDeadJob(db, adminA, q.id!, NOW)).toEqual({ retried: false }); // no longer dead
    expect((await auditActions(A.orgId, "job.retried"))).toHaveLength(1);
    await rejects(retryDeadJob(db, adminA, "nope"), "invalid");
  });
});

describe("integrations board", () => {
  const SECRET = "sk_live_SUPER_SECRET_VALUE_123";
  const env = {
    RESEND_API_KEY: SECRET, EMAIL_FROM_ADDRESS: "studio@secret-domain.test", TWILIO_AUTH_TOKEN: `${SECRET}-twilio`, MESSAGING_ENABLED: "true",
    ARKETA_API_KEY: `${SECRET}-arketa`, ARKETA_PARTNER_ID: "partner-xyz", LIVE_ARKETA_ENABLED: "false", DATABASE_URL: "postgres://user:pw@host/db",
  };
  const runtime = { email: "mock", sms: "mock", appleWallet: "preview", googleWallet: "preview" } as const;
  const row = (provider: string, mode: "mock" | "live", status: "connected" | "disabled" | "error" | "demo") => ({ provider, mode, status, last_health_at: NOW, health: { note: "ok" } });

  it("reports env var NAMES with set/not-set booleans only and never their values", () => {
    const board = buildIntegrationBoard({ rows: [], credentialsStored: {}, env, runtime });
    const text = JSON.stringify(board);
    for (const [k, v] of Object.entries(env)) if (!k.endsWith("_ENABLED")) expect(text).not.toContain(v); // flags legitimately appear as booleans
    const resend = board.find((b) => b.provider === "resend")!;
    expect(resend.env.find((e) => e.name === "RESEND_API_KEY")).toEqual({ name: "RESEND_API_KEY", kind: "secret", set: true });
    expect(resend.env.find((e) => e.name === "RESEND_WEBHOOK_SECRET")).toEqual({ name: "RESEND_WEBHOOK_SECRET", kind: "secret", set: false });
    expect(resend.env.find((e) => e.name === "MESSAGING_ENABLED")).toMatchObject({ kind: "flag", set: true, enabled: true });
    expect(board.find((b) => b.provider === "arketa")!.env.find((e) => e.name === "LIVE_ARKETA_ENABLED")).toMatchObject({ set: true, enabled: false });
  });

  it("never shows a mock as live: the effective mode comes from the running build, not the database label", () => {
    const board = buildIntegrationBoard({ rows: [row("resend", "live", "connected"), row("twilio", "live", "connected"), row("arketa", "live", "connected")], credentialsStored: { arketa: true }, env, runtime });
    const resend = board.find((b) => b.provider === "resend")!;
    expect(resend.stored).toMatchObject({ mode: "live", status: "connected" }); // what the table claims
    expect(resend.effectiveMode).toBe("mock"); // what this build would actually do
    expect(resend.requiredToGoLive.join(" ")).toContain("test doubles");
    expect(board.find((b) => b.provider === "arketa")!.effectiveMode).toBe("mock"); // LIVE_ARKETA_ENABLED is off
    expect(board.find((b) => b.provider === "apple_wallet")!.effectiveMode).toBe("preview");
    expect(board.find((b) => b.provider === "csv")!.effectiveMode).toBe("manual");
  });

  it("arketa is live only when connection, switch and credentials all agree, and is still flagged as unverified", () => {
    const live = buildIntegrationBoard({ rows: [row("arketa", "live", "connected")], credentialsStored: {}, env: { ...env, LIVE_ARKETA_ENABLED: "true" }, runtime });
    const a = live.find((b) => b.provider === "arketa")!;
    expect(a.effectiveMode).toBe("live");
    expect(a.liveUnverified).toBe(true);
    expect(a.requiredToGoLive.join(" ")).toContain("UNVERIFIED");
    const noCreds = buildIntegrationBoard({ rows: [row("arketa", "live", "connected")], credentialsStored: {}, env: { LIVE_ARKETA_ENABLED: "true" }, runtime });
    expect(noCreds.find((b) => b.provider === "arketa")!.effectiveMode).toBe("mock");
    expect(noCreds.find((b) => b.provider === "arketa")!.requiredToGoLive).toEqual(expect.arrayContaining(["ARKETA_API_KEY must be set", "ARKETA_PARTNER_ID must be set"]));
    const disabled = buildIntegrationBoard({ rows: [row("arketa", "live", "disabled")], credentialsStored: {}, env: { ...env, LIVE_ARKETA_ENABLED: "true" }, runtime });
    expect(disabled.find((b) => b.provider === "arketa")!.effectiveMode).toBe("mock");
  });

  it("connection rows are read through the end-user column grants and never include the encrypted credential blob", async () => {
    await db.query(
      `insert into integration_connections (organization_id, provider, mode, status, config_encrypted, last_health_at, health) values ($1,'resend','live','connected',$2,$3,$4::jsonb)`,
      [A.orgId, encryptJson({ apiKey: "re_do_not_leak" }), NOW.toISOString(), JSON.stringify({ note: "healthy" })]);
    // as a staff actor (RLS + column grants): works, and the secret column is not in the result
    const asOwner = await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => loadConnectionRows(tx, A.orgId));
    expect(asOwner.map((r) => r.provider)).toEqual(["resend"]);
    expect(Object.keys(asOwner[0])).not.toContain("config_encrypted");
    expect(JSON.stringify(asOwner)).not.toContain("re_do_not_leak");
    // the credential blob is not even selectable by the staff role
    await expect(withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => tx.query("select config_encrypted from integration_connections"))).rejects.toMatchObject({ code: "42501" });
    // the server-side presence check yields booleans only
    expect(await loadCredentialPresence(db, A.orgId)).toEqual({ resend: true });
    // tenant isolation
    expect(await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => loadConnectionRows(tx, B.orgId))).toEqual([]);
    // front desk / analyst cannot read connections at all
    expect(await withActor(db, { kind: "staff", userId: A.users.analyst }, (tx) => loadConnectionRows(tx, A.orgId))).toEqual([]);
  });
});

describe("pure helpers", () => {
  it("changedPaths names the leaves that differ, including nested objects and arrays", () => {
    expect(changedPaths({ a: 1, b: { c: 2, d: [1, 2] } }, { a: 1, b: { c: 3, d: [1, 2] } })).toEqual(["b.c"]);
    expect(changedPaths({ a: 1, b: { d: [1, 2] } }, { a: 1, b: { d: [2, 1] } })).toEqual(["b.d"]);
    expect(changedPaths({ a: 1 }, { a: 1, z: null })).toEqual(["z"]); // a newly stored key is a change
    expect(changedPaths({ a: 1 }, { a: 1 })).toEqual([]);
    expect(changedPaths({ k: { x: 1, y: 2 } }, { k: { x: 9, y: 8 } }).sort()).toEqual(["k.x", "k.y"]);
  });

  it("budgets are keyed by the UTC first of the month (matching the campaigns engine)", () => {
    expect(budgetMonth(new Date("2026-03-31T23:59:59Z"))).toBe("2026-03-01");
    expect(budgetMonth(new Date("2026-04-01T00:00:00Z"))).toBe("2026-04-01");
  });

  it("describes job cadence in plain English and lists every recurring job", () => {
    expect(describeCadence(5)).toBe("every 5 minutes");
    expect(describeCadence(60)).toBe("hourly");
    expect(describeCadence(180)).toBe("every 3 hours");
    expect(describeCadence(1440)).toBe("daily");
    expect(describeCadence(2880)).toBe("every 2 days");
    expect(recurringSchedule().map((r) => r.jobType).sort()).toEqual(Object.keys(DEFAULT_SCHEDULE).sort());
  });

  it("env presence reports booleans only: flags parse on/off, an enum asks for live", () => {
    const env = { A: "value", B: "  ", C: "TRUE", D: "0", ARKETA_MODE: "live" };
    expect(presence(env, "A", "secret")).toEqual({ name: "A", kind: "secret", set: true });
    expect(presence(env, "B", "secret")).toEqual({ name: "B", kind: "secret", set: false });
    expect(presence(env, "C", "flag")).toMatchObject({ set: true, enabled: true });
    expect(presence(env, "D", "flag")).toMatchObject({ set: true, enabled: false });
    expect(presence(env, "Z", "flag")).toMatchObject({ set: false, enabled: false });
    expect(presence(env, "ARKETA_MODE", "flag")).toMatchObject({ enabled: true });
    expect(presence({ ARKETA_MODE: "mock" }, "ARKETA_MODE", "flag")).toMatchObject({ enabled: false });
  });
});

describe("server actions: permission gate, field errors and honest messages", () => {
  let C: TestOrg;
  let owner: SettingsPrincipal;
  let admin: SettingsPrincipal;
  let manager: SettingsPrincipal & { locationIds: string[] };
  beforeAll(async () => {
    C = await makeOrg(db);
    owner = { orgId: C.orgId, userId: C.users.owner, role: "owner" };
    admin = { orgId: C.orgId, userId: await makeUser(db, C.orgId, "org_admin"), role: "org_admin" };
    manager = { orgId: C.orgId, userId: C.users.manager, role: "studio_manager", locationIds: [C.locId] };
  });
  const as = (p: typeof acting) => { acting = p; };
  const denied = expect.stringContaining("do not have permission");

  it("settings: server-side validation returns per-field errors; saving reports what changed and the new version", async () => {
    as(owner);
    const bad = await settingsActions.saveRetentionAction({ ...validRetention(), weights: { recency: 0.9, cadenceDecline: 0.3, absoluteInactivity: 0.2, cancellations: 0.1 } });
    expect(bad).toMatchObject({ ok: false, fieldErrors: { "weights.recency": expect.stringContaining("add up to exactly 1") } });
    const good = await settingsActions.saveRetentionAction(validRetention());
    expect(good).toMatchObject({ ok: true, message: "Retention settings saved." });
    expect(good.details?.join(" ")).toMatch(/weights\.recency/);
    expect(good.details?.join(" ")).toMatch(/version is now 2/);
    expect(await settingsActions.saveRetentionAction(validRetention())).toMatchObject({ ok: true, message: expect.stringContaining("nothing changed") });
    const badUrl = await settingsActions.saveBrandingAction({ name: "X", shortName: "X", supportEmail: "a@b.test", scheduleUrl: "http://insecure.test", membershipUrl: "", termsUrl: "", primaryColor: "#112233", accentColor: "#112233", inkColor: "#112233" });
    expect(badUrl).toMatchObject({ ok: false, fieldErrors: { scheduleUrl: expect.stringContaining("https") } });
  });

  it("settings: wrong roles get a plain refusal and nothing changes", async () => {
    for (const who of [manager, null]) {
      as(who);
      expect(await settingsActions.saveCostsAction({})).toMatchObject({ ok: false, message: denied });
      expect(await settingsActions.saveBudgetAction({ budgetCents: 100 })).toMatchObject({ ok: false, message: denied });
      expect(await settingsActions.setPromotionalSendingAction(true)).toMatchObject({ ok: false, message: denied });
    }
    as(admin);
    expect(await settingsActions.setPromotionalSendingAction(true)).toMatchObject({ ok: false, message: denied }); // owner-only
    expect((await loadSettings(db, C.orgId)).promotionalSendingEnabled).toBe(false);
  });

  it("the sending switch tells the owner what it does (and does not) do", async () => {
    as(owner);
    const on = await settingsActions.setPromotionalSendingAction(true);
    expect(on).toMatchObject({ ok: true, message: "Promotional sending is now ON." });
    expect(on.details?.join(" ")).toMatch(/only affects LIVE providers.*MOCK/);
    expect(await settingsActions.setPromotionalSendingAction(true)).toMatchObject({ ok: true, message: expect.stringContaining("already on") });
    expect(await settingsActions.setPromotionalSendingAction(false)).toMatchObject({ ok: true, message: "Promotional sending is now OFF." });
  });

  it("budget: administrator sets it, an exception needs a budget first and records the approver", async () => {
    as(admin);
    expect(await settingsActions.saveBudgetExceptionAction({ exceptionCents: 500 })).toMatchObject({ ok: false, message: expect.stringContaining("Set this month's campaign budget") });
    expect(await settingsActions.saveBudgetAction({ budgetCents: 25_000 })).toMatchObject({ ok: true, message: expect.stringContaining("$250.00") });
    expect(await settingsActions.saveBudgetExceptionAction({ exceptionCents: 5_000 })).toMatchObject({ ok: true, message: expect.stringContaining("recorded under your name") });
    expect(await loadBudgetRow(db, C.orgId, new Date())).toMatchObject({ budgetCents: 25_000, exceptionCents: 5_000, exceptionApprovedBy: { id: admin.userId } });
    expect(await settingsActions.saveBudgetAction({ budgetCents: -1 })).toMatchObject({ ok: false });
  });

  it("templates: previews use SAMPLE values, bad variables are reported before saving, versions are created and toggled", async () => {
    as(owner);
    const ok = await templateActions.previewTemplateAction({ channel: "sms", body: "Hi {{first_name}}, spots open in {{class_name}}. {{booking_link}}" });
    expect(ok).toMatchObject({ ok: true, errors: [] });
    expect(ok.body).toContain("Hi Sample");
    expect(ok.body).toContain("Reply STOP to opt out.");
    expect(await templateActions.previewTemplateAction({ channel: "sms", body: "Hi {{nickname}} {{booking_link}}" })).toMatchObject({ ok: false, errors: [expect.stringContaining("{{nickname}}")] });
    expect(await templateActions.previewTemplateAction({ channel: "email", body: "Hi {{first_name}} {{booking_link}}" })).toMatchObject({ ok: false, errors: [expect.stringContaining("subject")] });
    expect((await templateActions.previewTemplateAction({ channel: "bogus", body: "x" })).ok).toBe(false);

    const saved = await templateActions.createTemplateVersionAction({ key: "win_back", channel: "sms", body: "We miss you, {{first_name}}! {{booking_link}}" });
    expect(saved).toMatchObject({ ok: true, message: expect.stringContaining("version 1") });
    expect(await templateActions.createTemplateVersionAction({ key: "win_back", channel: "sms", body: "Hello {{ghost}} {{booking_link}}" })).toMatchObject({ ok: false, message: expect.stringContaining("{{ghost}}") });
    const row = (await rows<{ id: string }>("select id from notification_templates where organization_id = $1 and key = 'win_back'", [C.orgId]))[0];
    expect(await templateActions.setTemplateActiveAction(row.id, false)).toMatchObject({ ok: true, message: "Version deactivated." });
    expect(await templateActions.setTemplateActiveAction("nope", false)).toMatchObject({ ok: false });

    as(manager);
    expect(await templateActions.createTemplateVersionAction({ key: "win_back", channel: "sms", body: "We miss you, {{first_name}}! {{booking_link}}" })).toMatchObject({ ok: false, message: denied });
    expect(await templateActions.previewTemplateAction({ channel: "sms", body: "Hi {{first_name}}" })).toMatchObject({ ok: false, errors: [expect.stringContaining("unavailable")] });
  });

  it("automations: run-now reports skipped jobs by name; managers cannot run or retry; unknown jobs fail politely", async () => {
    as(admin);
    const run = await automationActions.runSchedulerAction();
    expect(run).toMatchObject({ ok: true, message: expect.stringContaining("Scheduler ran") });
    expect(run.details?.join(" ")).toMatch(/SKIPPED and did no work.*sync members/);
    expect(await automationActions.retryJobAction(randomUUID())).toMatchObject({ ok: false, message: "Job not found" });
    expect(await automationActions.retryJobAction("not-a-uuid")).toMatchObject({ ok: false });
    as(manager);
    expect(await automationActions.runSchedulerAction()).toMatchObject({ ok: false, message: denied });
    expect(await automationActions.retryJobAction(randomUUID())).toMatchObject({ ok: false, message: denied });
  });
});
