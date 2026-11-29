import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createTestDb } from "../helpers/db";
import { attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { addHours } from "@/lib/time";
import { createCampaign } from "@/modules/campaigns/service";
import { processAttendanceEvent, redeemReward } from "@/modules/loyalty/service";
import { reconcileCampaignAttribution } from "@/modules/attribution/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { createPromotion, promotionSchema } from "@/modules/loyalty/admin";

let db: Database;
let A: TestOrg;
let role: "owner" | "frontDeskA" | "analyst" | "manager" | null = "owner";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/database", () => ({ getDb: async () => db }));
vi.mock("@/lib/auth/session", async () => {
  const { hasPermission, PermissionError } = await import("@/lib/auth/permissions");
  const session = () => {
    if (!role) return null;
    const roleName = ({ owner: "owner", frontDeskA: "front_desk", analyst: "analyst", manager: "studio_manager" } as const)[role];
    return { kind: "staff" as const, userId: A.users[role], orgId: A.orgId, role: roleName, locationIds: role === "frontDeskA" || role === "manager" ? [A.locId] : [] };
  };
  return {
    getStaffSession: async () => session(),
    assertStaff: async (permission: Parameters<typeof hasPermission>[1]) => {
      const s = session();
      if (!s || !hasPermission(s.role, permission)) throw new PermissionError(permission);
      return s;
    },
  };
});

vi.mock("@/lib/context", async () => {
  const actual = await vi.importActual<typeof import("@/lib/context")>("@/lib/context");
  const { hasPermission } = await import("@/lib/auth/permissions");
  return {
    ...actual,
    staffContext: async (permission?: Parameters<typeof hasPermission>[1]) => {
      if (!role) throw new Error("REDIRECT /login");
      const roleName = ({ owner: "owner", frontDeskA: "front_desk", analyst: "analyst", manager: "studio_manager" } as const)[role];
      if (permission && !hasPermission(roleName, permission)) throw new Error(`REDIRECT forbidden (${roleName} lacks ${permission})`);
      const userId = A.users[role];
      const actor = { kind: "staff", userId } as const;
      const locationIds = role === "frontDeskA" || role === "manager" ? [A.locId] : [];
      return {
        session: { kind: "staff", userId, email: "x@y.test", name: "T", orgId: A.orgId, orgName: "Org", role: roleName, locationIds, isDemoUser: true },
        db, actor, now: NOW, isDemoData: true, locationScope: locationIds.length ? locationIds : undefined,
        org: { id: A.orgId, name: "Test Org", slug: "t", isDemo: true, tz: "America/Chicago", branding: {}, promotionalSendingEnabled: false },
        run: (fn: Parameters<typeof withActor>[2]) => withActor(db, actor, fn),
      };
    },
  };
});

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  const type = await makeClassType(db, A.orgId);
  const m1 = await makeMember(db, A.orgId, { first: "Ana" });
  const m2 = await makeMember(db, A.orgId, { first: "Bo" });
  for (const m of [m1, m2]) {
    await enrolled(db, A.orgId, m);
    for (const id of await attendMany(db, { orgId: A.orgId, memberId: m, locId: A.locId, count: 10 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: A.orgId, attendanceEventId: id, now: NOW }));
  }
  await db.query("update issued_rewards set issued_at = $2 where organization_id = $1", [A.orgId, addHours(NOW, -30).toISOString()]);
  const code = async (m: string, rule: string) => (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards where member_id=$1 and reward_rule_id=$2", [m, rule])).rows[0].redemption_code;
  await redeemReward(db, { kind: "staff", userId: A.users.owner }, { organizationId: A.orgId, locationId: A.locId, code: await code(m1, A.guestRuleId), now: addHours(NOW, -2) });
  await redeemReward(db, { kind: "staff", userId: A.users.owner }, { organizationId: A.orgId, locationId: A.locId, code: await code(m1, A.socksRuleId), now: addHours(NOW, -3) });
  const target = await makeClass(db, A.orgId, A.locId, { startsAt: addHours(NOW, 20), capacity: 40, classTypeId: type });
  const cid = await db.transaction((tx) => createCampaign(tx, { organizationId: A.orgId, name: "Win <back> & more", objective: "quiet_class", targetClassId: target, status: "completed", holdoutPct: 50 }));
  for (const [m, arm] of [[m1, "treatment"], [m2, "holdout"]] as const) {
    let nid: string | null = null;
    if (arm === "treatment") {
      nid = randomUUID();
      await db.query(`insert into notifications (id, organization_id, member_id, campaign_id, channel, kind, status, idempotency_key, sent_at, scheduled_for, cost_cents) values ($1,$2,$3,$4,'sms','promotional','sent',$5,$6,$6,3)`, [nid, A.orgId, m, cid, randomUUID(), addHours(NOW, -5).toISOString()]);
    }
    await db.query("insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,$4,'t')", [A.orgId, cid, m, arm]);
    await db.query("insert into campaign_recipients (organization_id, campaign_id, member_id, target_class_id, status, notification_id) values ($1,$2,$3,$4,$5,$6)", [A.orgId, cid, m, target, arm === "treatment" ? "sent" : "holdout", nid]);
  }
  await book(db, { orgId: A.orgId, classId: target, memberId: m1, locId: A.locId, bookedAt: addHours(NOW, -1) });
  await db.query("insert into purchase_records (organization_id, source, external_id, member_id, location_id, purchased_at, kind, amount_cents) values ($1,'t','p',$2,$3,$4,'drop_in',3000)", [A.orgId, m1, A.locId, addHours(NOW, -2).toISOString()]);
  await reconcileCampaignAttribution(db, { organizationId: A.orgId, now: NOW });
  await evaluateMemberRisk(db, { organizationId: A.orgId, now: NOW });
  await withActor(db, { kind: "staff", userId: A.users.owner }, (tx) => createPromotion(tx, { kind: "staff", userId: A.users.owner }, {
    organizationId: A.orgId, now: NOW,
    values: promotionSchema.parse({ name: "Double <b>stamps</b>", startsAt: "2026-03-10T08:00", endsAt: "2026-03-20T20:00", multiplier: "2", minAction: "reservation_after_start", terms: "Terms: book after the start and attend; stamps awarded on check-in." }) }));
});
afterAll(async () => db.close());

const sp = (o: Record<string, string> = {}) => Promise.resolve(o);
const html = async (load: () => Promise<{ default: (p: never) => unknown }>, props: Record<string, unknown> = {}) => {
  const mod = await load();
  const el = await (mod.default as (p: unknown) => Promise<React.ReactElement>)(props);
  return renderToString(el).replaceAll("<!-- -->", "");
};
const clean = (h: string) => { expect(h).not.toMatch(/undefined|NaN|\[object Object\]/); };
// The pages' dynamic data is read with `NOW` (March 2026), not the wall clock.

describe("page render smoke", () => {
  it("rewards desk (front desk)", async () => {
    role = "frontDeskA";
    const h = await html(() => import("@/app/(dashboard)/dashboard/rewards/page"), { searchParams: sp() });
    clean(h);
    for (const s of ["Rewards desk", "Scan the QR code or type the short code", "Open fulfillment tasks (1)", "Guest pass", "Mark done", "Recent redemptions", "Issued rewards", "Not delivered automatically"]) expect(h).toContain(s);
    expect(h).not.toMatch(/redemption_code/);
    const filtered = await html(() => import("@/app/(dashboard)/dashboard/rewards/page"), { searchParams: sp({ status: "redeemed", page: "1" }) });
    clean(filtered);
    expect(filtered).toContain("redeemed");
  });

  it("loyalty overview (owner, manager, analyst)", async () => {
    for (const r of ["owner", "manager", "analyst"] as const) {
      role = r;
      const h = await html(() => import("@/app/(dashboard)/dashboard/loyalty/page"), { searchParams: sp({ range: "90" }) });
      clean(h);
      for (const s of ["Loyalty", "Enrolled accounts", "Stamps awarded per week", "Rewards funnel", "Reward rules", "Promotions", "Outstanding liability"]) expect(h).toContain(s);
      expect(h).toContain("Double &lt;b&gt;stamps&lt;/b&gt;"); // untrusted text is escaped
      expect(h.includes("Edit program")).toBe(r === "owner");
    }
  });

  it("program admin: owner renders the forms; the other roles are turned away", async () => {
    role = "owner";
    const h = await html(() => import("@/app/(dashboard)/dashboard/loyalty/program/page"));
    clean(h);
    for (const s of ["Program settings", "Historical credit", "Reward rules", "Add a reward", "New double-stamp promotion", "Published terms (required)", "End promotion", "only stops <strong>new</strong> enrolments", "Save program", "Save reward"]) expect(h).toContain(s);
    for (const r of ["manager", "frontDeskA", "analyst"] as const) { role = r; await expect(html(() => import("@/app/(dashboard)/dashboard/loyalty/program/page"))).rejects.toThrow(/REDIRECT/); }
  });

  it("revenue", async () => {
    role = "owner";
    const h = await html(() => import("@/app/(dashboard)/dashboard/revenue/page"), { searchParams: sp({ range: "90" }) });
    clean(h);
    for (const s of ["Recorded sales", "Existing class-pack redemptions", "Reward fulfillment cost", "Reward retail value", "Campaign results", "Correlation, not proven revenue", "Insufficient sample", "not causal revenue"]) expect(h).toContain(s);
    expect(h).toContain("Win &lt;back&gt; &amp; more");
    const filtered = await html(() => import("@/app/(dashboard)/dashboard/revenue/page"), { searchParams: sp({ range: "28", studio: A.locId, membership: "drop_in" }) });
    clean(filtered);
    role = "frontDeskA";
    await expect(html(() => import("@/app/(dashboard)/dashboard/revenue/page"), { searchParams: sp() })).rejects.toThrow(/REDIRECT/);
  });

  it("reports index, weekly and monthly", async () => {
    role = "owner";
    let h = await html(() => import("@/app/(dashboard)/dashboard/reports/page"));
    clean(h);
    for (const s of ["Studio performance", "Member retention", "Reward activity", "Campaign results", "Revenue attribution", "Class occupancy", "Reward fulfillment costs", "/api/reports/class_occupancy", "Download CSV", "Recent exports"]) expect(h).toContain(s);
    role = "manager";
    h = await html(() => import("@/app/(dashboard)/dashboard/reports/page"));
    expect(h).toContain("can view reports but not export");
    expect(h).toContain("disabled");
    role = "owner";
    h = await html(() => import("@/app/(dashboard)/dashboard/reports/weekly/page"), { searchParams: sp({ end: "2026-03-11" }) });
    clean(h);
    for (const s of ["Weekly management report", "2026-03-05 to 2026-03-11", "Occupancy", "Retention", "Loyalty", "Rewards", "Campaigns", "Paid sales", "Print this report", "no-print"]) expect(h).toContain(s);
    h = await html(() => import("@/app/(dashboard)/dashboard/reports/monthly/page"), { searchParams: sp({ month: "2026-02" }) });
    clean(h);
    expect(h).toContain("Monthly management report");
    expect(h).toContain("2026-02-01 to 2026-02-28");
    h = await html(() => import("@/app/(dashboard)/dashboard/reports/weekly/page"), { searchParams: sp({ end: "garbage" }) });
    expect(h).toContain("Showing the current week");
    role = "frontDeskA";
    await expect(html(() => import("@/app/(dashboard)/dashboard/reports/weekly/page"), { searchParams: sp() })).rejects.toThrow(/REDIRECT/);
  });

  it("client forms render with props", async () => {
    const { RedeemDesk } = await import("@/components/loyalty/staff/redeem-desk");
    const h = renderToString(createElement(RedeemDesk, { studios: [{ id: A.locId, name: "Studio a" }] }));
    clean(h);
    expect(h).toContain("Look up");
  });
});

const fd = (o: Record<string, string | string[]>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x); return f; };

describe("server actions", () => {
  it("desk: look up, wrong studio, redeem, double redeem, task completion", async () => {
    const rw = await import("@/app/(dashboard)/dashboard/rewards/actions");
    role = "frontDeskA";
    const idle = { kind: "idle" } as const;
    const code = (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards where member_id = (select id from members where first_name='Bo') and reward_rule_id = $1", [A.guestRuleId])).rows[0].redemption_code;

    expect(await rw.lookupAction(idle, fd({ reference: "" }))).toMatchObject({ kind: "error", error: { title: "Enter a code" } });
    expect(await rw.lookupAction(idle, fd({ reference: "ZZZZZZZZ" }))).toMatchObject({ kind: "error", error: { title: "No reward found" } });
    expect(await rw.lookupAction(idle, fd({ reference: "abc.def" }))).toMatchObject({ kind: "error", error: { title: "QR code not recognised" } });
    const found = await rw.lookupAction(idle, fd({ reference: code.toLowerCase() }));
    expect(found).toMatchObject({ kind: "found", view: { memberFirstName: "Bo", rewardName: "Guest pass", status: "available", requiresStaffFulfillment: true, studioRestriction: null, rewardTypeLabel: "Guest pass" } });

    const redeemIdle = { kind: "idle" } as const;
    expect(await rw.redeemAction(redeemIdle, fd({ reference: code, studioId: A.locId2 }))).toMatchObject({ kind: "error", error: { title: "Not permitted" } }); // not the front desk's studio
    expect(await rw.redeemAction(redeemIdle, fd({ reference: code, studioId: "nope" }))).toMatchObject({ kind: "error", error: { title: "Choose a studio" } });
    expect(await rw.redeemAction(redeemIdle, fd({ reference: code, studioId: randomUUID() }))).toMatchObject({ kind: "error", error: { title: "Not permitted" } });
    const ok = await rw.redeemAction(redeemIdle, fd({ reference: code, studioId: A.locId, notes: "size M" }));
    expect(ok).toMatchObject({ kind: "success", rewardName: "Guest pass", studioName: "Studio a", costLabel: "$15.00", taskCreated: true });
    expect(await rw.redeemAction(redeemIdle, fd({ reference: code, studioId: A.locId }))).toMatchObject({ kind: "error", error: { title: "Already redeemed" } });
    expect((await db.query<{ notes: string }>("select notes from reward_redemptions order by redeemed_at desc limit 1")).rows[0].notes).toBe("size M");

    const task = (await db.query<{ id: string }>("select id from fulfillment_tasks where status='open' limit 1")).rows[0].id;
    const formIdle = { status: "idle" } as const;
    expect(await rw.completeTaskAction(formIdle, fd({ taskId: "bad" }))).toMatchObject({ status: "error" });
    expect(await rw.completeTaskAction(formIdle, fd({ taskId: task }))).toMatchObject({ status: "ok" });
    expect(await rw.completeTaskAction(formIdle, fd({ taskId: task }))).toMatchObject({ status: "error", message: "This task was already marked done." });
  });

  it("program management: permission gate, validation echo, saves, requeue message", async () => {
    const la = await import("@/app/(dashboard)/dashboard/loyalty/actions");
    const idle = { status: "idle" } as const;
    for (const r of ["frontDeskA", "manager", "analyst"] as const) { role = r; await expect(la.updateProgramAction(idle, fd({ name: "x" }))).rejects.toThrow(/Missing permission/); }
    role = "owner";
    const bad = await la.updateProgramAction(idle, fd({ name: "Card", stampsPerClass: "1", cycleLength: "0", maxStampMultiplier: "2", historicalCreditEnabled: "on" }));
    expect(bad).toMatchObject({ status: "error", fieldErrors: { cycleLength: expect.any(String), historicalCreditCutoff: expect.any(String) }, values: { name: "Card" } });
    const ok = await la.updateProgramAction(idle, fd({ name: "Renamed", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", membershipTypes: ["unlimited", "class_pack"] }));
    expect(ok).toMatchObject({ status: "ok" });
    expect(ok.message).toMatch(/Program saved\./);
    expect(await la.updateProgramAction(idle, fd({ name: "Renamed", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2", membershipTypes: ["unlimited", "class_pack"] }))).toMatchObject({ message: "Nothing changed." });
    await la.updateProgramAction(idle, fd({ name: "Renamed", stampsPerClass: "1", cycleLength: "10", maxStampMultiplier: "2" })); // restore

    const rule = await la.saveRewardRuleAction(idle, fd({ name: "Tote bag", rewardType: "merchandise", milestoneStamps: "7", fulfillmentCost: "4.25", retailValue: "20", repeatEachCycle: "on", isActive: "on" }));
    expect(rule).toMatchObject({ status: "ok", message: "Reward added." });
    const id = (await db.query<{ id: string }>("select id from reward_rules where name = 'Tote bag'")).rows[0].id;
    expect(await la.saveRewardRuleAction(idle, fd({ ruleId: id, name: "Tote bag", rewardType: "merchandise", milestoneStamps: "11", fulfillmentCost: "4.25", retailValue: "20" }))).toMatchObject({ status: "error", message: expect.stringMatching(/card length/) });
    expect(await la.saveRewardRuleAction(idle, fd({ ruleId: id, name: "Tote bag", rewardType: "merchandise", milestoneStamps: "7", fulfillmentCost: "five", retailValue: "20" }))).toMatchObject({ status: "error", fieldErrors: { fulfillmentCost: expect.any(String) } });
    expect(await la.saveRewardRuleAction(idle, fd({ ruleId: "not-a-uuid", name: "Tote bag", rewardType: "merchandise", milestoneStamps: "7", fulfillmentCost: "4", retailValue: "20" }))).toMatchObject({ status: "error", message: "Reward rule not found." });

    const promo = await la.createPromotionAction(idle, fd({ name: "Weekend double", startsAt: "2026-03-14T08:00", endsAt: "2026-03-29T20:00", multiplier: "2", minAction: "any_booking", terms: "x" }));
    expect(promo).toMatchObject({ status: "error", fieldErrors: { terms: expect.any(String) } });
    const promoOk = await la.createPromotionAction(idle, fd({ name: "Weekend double", startsAt: "2099-03-14T08:00", endsAt: "2099-03-29T20:00", multiplier: "2", minAction: "any_booking", terms: "Terms: stamps double for any booking in the window; awarded on check-in." }));
    expect(promoOk).toMatchObject({ status: "ok" });
    const pid = (await db.query<{ id: string }>("select id from promotions where name = 'Weekend double'")).rows[0].id;
    expect(await la.endPromotionAction(idle, fd({ promotionId: pid }))).toMatchObject({ status: "ok", message: "Promotion canceled before it started." });
    expect(await la.endPromotionAction(idle, fd({ promotionId: pid }))).toMatchObject({ status: "error", message: "This promotion has already ended." });
  });
});

describe("CSV route handler", () => {
  const get = async (type: string, qs = "") => {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("@/app/api/reports/[type]/route");
    return GET(new NextRequest(`http://localhost/api/reports/${type}${qs}`), { params: Promise.resolve({ type }) });
  };
  it("401 anonymous, 403 front desk and studio manager, 404 unknown, 400 bad parameters", async () => {
    role = null;
    expect((await get("class_occupancy")).status).toBe(401);
    for (const r of ["frontDeskA", "manager"] as const) {
      role = r;
      const res = await get("class_occupancy");
      expect(res.status).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Content-Disposition")).toBeNull();
      expect(await res.text()).not.toContain("Studio a");
    }
    role = "owner";
    expect((await get("nope")).status).toBe(404);
    expect((await get("class_occupancy", "?range=31")).status).toBe(400);
    expect((await get("class_occupancy", "?studio=%27%20or%201%3D1")).status).toBe(400);
  });
  it("200 for an authorised role: attachment, no-store, BOM + CRLF CSV, audited", async () => {
    role = "analyst";
    const before = (await db.query<{ n: number }>("select count(*)::int n from audit_logs where action = 'report.exported'")).rows[0].n;
    const res = await get("reward_fulfillment_costs", "?range=90");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="ocp-reward-fulfillment-costs_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM so spreadsheet apps read names correctly
    const body = new TextDecoder("utf-8", { ignoreBOM: false }).decode(bytes.slice(3));
    expect(body.startsWith("reward_rule_id,reward,")).toBe(true);
    expect(body).toContain("\r\n");
    expect((await db.query<{ n: number }>("select count(*)::int n from audit_logs where action = 'report.exported'")).rows[0].n).toBe(before + 1);
  });
});
