import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { addStaffMember } from "@/modules/organizations/staff";
import { finishImport, importCsvFiles } from "@/modules/organizations/csv-import";
import { enrollMember } from "@/modules/loyalty/service";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
const authUser = async () => { const id = randomUUID(); await db.query("insert into auth.users (id, email) values ($1,$2)", [id, `${id}@t.test`]); return id; };

describe("addStaffMember", () => {
  it("links a login to the organization with a role and studios", async () => {
    const org = await makeOrg(db);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    const studios = (await db.query<{ slug: string }>("select slug from locations where organization_id = $1 order by slug", [org.orgId])).rows.map((r) => r.slug);
    const userId = await authUser();
    const r = await addStaffMember(db, { organizationSlug: slug, userId, email: "desk@example.test", fullName: "Front Desk", role: "front_desk", studioSlugs: [studios[0]] });
    expect(r.studios).toEqual([studios[0]]);
    const m = await one<{ role: string; location_ids: string[]; is_active: boolean }>("select role, location_ids, is_active from organization_memberships where organization_id = $1 and user_id = $2", [org.orgId, userId]);
    expect(m).toMatchObject({ role: "front_desk", is_active: true });
    expect(m.location_ids).toEqual([org.locId]);
    expect((await db.query("select 1 from audit_logs where organization_id = $1 and action = 'staff.added'", [org.orgId])).rowCount).toBe(1);
  });

  it("is repeatable: a second call changes the role instead of duplicating", async () => {
    const org = await makeOrg(db);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    const userId = await authUser();
    await addStaffMember(db, { organizationSlug: slug, userId, email: "a@example.test", fullName: "A", role: "analyst" });
    await addStaffMember(db, { organizationSlug: slug, userId, email: "a@example.test", fullName: "A", role: "org_admin" });
    const rows = (await db.query<{ role: string }>("select role from organization_memberships where organization_id = $1 and user_id = $2", [org.orgId, userId])).rows;
    expect(rows).toEqual([{ role: "org_admin" }]);
  });

  it("refuses studio-scoped roles without a studio, unknown studios, unknown organizations and the owner role", async () => {
    const org = await makeOrg(db);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    const base = { userId: await authUser(), email: "x@example.test", fullName: "X" };
    await expect(addStaffMember(db, { ...base, organizationSlug: slug, role: "front_desk" })).rejects.toThrow(/at least one studio/);
    await expect(addStaffMember(db, { ...base, organizationSlug: slug, role: "front_desk", studioSlugs: ["nope"] })).rejects.toThrow(/Unknown studio/);
    await expect(addStaffMember(db, { ...base, organizationSlug: "no-such-org", role: "analyst" })).rejects.toThrow(/No organization/);
    await expect(addStaffMember(db, { ...base, organizationSlug: slug, role: "owner" as never })).rejects.toThrow();
  });
});

describe("importCsvFiles: loading a beta cohort from an authorised export", () => {
  const T0 = addHours(NOW, -24 * 14);
  const iso = (h: number) => addHours(T0, h).toISOString();
  const files = () => ({
    locations: "external_id,name\nL1,Studio One\n",
    clients: [
      "external_id,first_name,last_name,email,phone,preferred_location_external_id",
      "c1,Ava,Stone,ava@example.test,2145550101,L1",
      "c2,Ben,Reed,ben@example.test,2145550102,L1",
    ].join("\n") + "\n",
    classes: [
      "external_id,location_external_id,starts_at,ends_at,capacity,status,class_type_name,instructor_name",
      `k1,L1,${iso(2)},${iso(3)},10,completed,Reformer,Sam K.`,
      `k2,L1,${iso(26)},${iso(27)},10,completed,Reformer,Sam K.`,
    ].join("\n") + "\n",
    reservations: [
      "external_id,class_external_id,client_external_id,status,booked_at,attendance_status,attendance_at",
      `r1,k1,c1,confirmed,${iso(-20)},checked_in,${iso(2)}`,
      `r2,k2,c1,confirmed,${iso(-20)},checked_in,${iso(26)}`,
      `r3,k2,c2,confirmed,${iso(-20)},no_show,${iso(26)}`,
      `r4,k2,c9,confirmed,${iso(-20)},checked_in,${iso(26)}`, // c9 is NOT in clients.csv: not part of the beta
    ].join("\n") + "\n",
  });
  async function realOrg() {
    const org = await makeOrg(db);
    await db.query("update organizations set is_demo = false where id = $1", [org.orgId]);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    return { org, slug };
  }

  it("imports exactly the people in clients.csv and rejects rows about anyone else", async () => {
    const { org, slug } = await realOrg();
    const r = await importCsvFiles(db, { organizationSlug: slug, files: files(), checkedInMeansVerified: true, now: NOW });
    const by = new Map(r.resources.map((x) => [x.resource, x] as const));
    expect(by.get("clients")).toMatchObject({ fetched: 2, upserted: 2, rejected: 0 });
    expect(by.get("reservations")!.upserted).toBe(3);
    expect(by.get("reservations")!.rejected + by.get("reservations")!.fetched - by.get("reservations")!.upserted).toBeGreaterThanOrEqual(1);
    const members = (await db.query<{ first_name: string }>("select first_name from members where organization_id = $1 and source = 'csv' order by first_name", [org.orgId])).rows;
    expect(members.map((m) => m.first_name)).toEqual(["Ava", "Ben"]); // nobody else exists in the beta
  });

  it("verifies check-ins only when asked, and is safe to repeat", async () => {
    const { org, slug } = await realOrg();
    await importCsvFiles(db, { organizationSlug: slug, files: files(), now: NOW });
    expect((await one<{ n: number }>("select count(*)::int n from attendance_events where organization_id = $1", [org.orgId])).n).toBe(3);
    expect((await one<{ n: number }>("select count(*)::int n from attendance_events where organization_id = $1 and verified", [org.orgId])).n).toBe(0); // unmarked = unverified

    await importCsvFiles(db, { organizationSlug: slug, files: files(), checkedInMeansVerified: true, now: NOW });
    await importCsvFiles(db, { organizationSlug: slug, files: files(), checkedInMeansVerified: true, now: NOW }); // again
    expect((await one<{ n: number }>("select count(*)::int n from attendance_events where organization_id = $1", [org.orgId])).n).toBe(3); // no duplicates
    expect((await one<{ n: number }>("select count(*)::int n from attendance_events where organization_id = $1 and verified and status = 'checked_in'", [org.orgId])).n).toBe(2);
    expect((await one<{ n: number }>("select count(*)::int n from members where organization_id = $1 and source = 'csv'", [org.orgId])).n).toBe(2);
    expect(await one("select 1 as x from integration_connections where organization_id = $1 and provider = 'csv' and mode = 'live' and status = 'connected'", [org.orgId])).toBeTruthy();
    expect((await db.query("select 1 from audit_logs where organization_id = $1 and action = 'csv.imported'", [org.orgId])).rowCount).toBe(3);
  });

  it("after the import, enrolled members' verified check-ins become stamps, and a no-show earns nothing", async () => {
    const { org, slug } = await realOrg();
    await importCsvFiles(db, { organizationSlug: slug, files: files(), checkedInMeansVerified: true, now: NOW });
    const id = async (n: string) => (await one<{ id: string }>("select id from members where organization_id = $1 and first_name = $2", [org.orgId, n])).id;
    for (const n of ["Ava", "Ben"]) {
      const memberId = await id(n);
      await db.transaction((tx) => enrollMember(tx, { organizationId: org.orgId, memberId, now: addHours(T0, -48) }));
    }
    const post = await finishImport(db, org.orgId, NOW);
    expect(post.dead).toBe(0);
    const stamps = async (n: string) => (await one<{ lifetime_stamps: number }>("select lifetime_stamps from loyalty_accounts where member_id = $1", [await id(n)])).lifetime_stamps;
    expect(await stamps("Ava")).toBe(2);
    expect(await stamps("Ben")).toBe(0);
  });

  it("refuses a demonstration organization, an unknown organization and an empty import", async () => {
    const demo = await makeOrg(db);
    const demoSlug = (await one<{ slug: string }>("select slug from organizations where id = $1", [demo.orgId])).slug;
    await expect(importCsvFiles(db, { organizationSlug: demoSlug, files: files() })).rejects.toThrow(/demonstration/);
    await expect(importCsvFiles(db, { organizationSlug: "nope", files: files() })).rejects.toThrow(/No organization/);
    const { slug } = await realOrg();
    await expect(importCsvFiles(db, { organizationSlug: slug, files: {} })).rejects.toThrow(/No CSV files/);
  });

  it("reports why rows were rejected, without echoing the raw row", async () => {
    const { slug } = await realOrg();
    const bad = files();
    bad.clients += "c3,,Nobody,nobody@example.test,2145550103,L1\n"; // first_name missing
    const r = await importCsvFiles(db, { organizationSlug: slug, files: bad, now: NOW });
    const c = r.resources.find((x) => x.resource === "clients")!;
    expect(c.rejected).toBe(1);
    expect(c.rejectedSamples.join(" ")).not.toMatch(/nobody@example\.test/);
  });
});

describe("studio names and messaging switches", () => {
  it("accepts a studio by name as well as by slug", async () => {
    const org = await makeOrg(db);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    const name = (await one<{ name: string }>("select name from locations where id = $1", [org.locId])).name;
    const userId = await authUser();
    await addStaffMember(db, { organizationSlug: slug, userId, email: "m@example.test", fullName: "M", role: "studio_manager", studioSlugs: [name.toUpperCase()] });
    expect((await one<{ location_ids: string[] }>("select location_ids from organization_memberships where user_id = $1", [userId])).location_ids).toEqual([org.locId]);
  });

  it("switches email between mock and live for a real organization, audits it, and never for a demonstration one", async () => {
    const { setMessagingConnection } = await import("@/modules/organizations/connections");
    const org = await makeOrg(db);
    const slug = (await one<{ slug: string }>("select slug from organizations where id = $1", [org.orgId])).slug;
    await expect(setMessagingConnection(db, { organizationSlug: slug, provider: "resend", mode: "live" })).rejects.toThrow(/demonstration/);
    await db.query("update organizations set is_demo = false where id = $1", [org.orgId]);
    expect(await setMessagingConnection(db, { organizationSlug: slug, provider: "resend", mode: "live" })).toMatchObject({ mode: "live", status: "connected" });
    expect(await one("select 1 as x from integration_connections where organization_id = $1 and provider = 'resend' and mode = 'live' and status = 'connected'", [org.orgId])).toBeTruthy();
    expect(await setMessagingConnection(db, { organizationSlug: slug, provider: "resend", mode: "mock" })).toMatchObject({ mode: "mock", status: "disabled" });
    expect((await db.query("select 1 from audit_logs where organization_id = $1 and action = 'integration.mode_changed'", [org.orgId])).rowCount).toBe(2);
    await expect(setMessagingConnection(db, { organizationSlug: slug, provider: "arketa" as never, mode: "live" })).rejects.toThrow();
  });
});

describe("activateProgram: taking the bootstrap draft live", () => {
  const TERMS = "Earn one stamp for every class you attend. Stamps come only from verified check-ins. Rewards are given at the front desk and can end at any time.";
  async function draftOrg() {
    const { bootstrapOrganization } = await import("@/modules/organizations/bootstrap");
    const userId = await authUser();
    const slug = `beta-${userId.slice(0, 8)}`;
    await bootstrapOrganization(db, { slug, name: "Beta Studio", ownerUserId: userId, ownerEmail: "o@example.test", ownerName: "Owner" });
    return slug;
  }

  it("replaces the placeholder rewards, publishes the terms and goes live", async () => {
    const { activateProgram } = await import("@/modules/organizations/program");
    const slug = await draftOrg();
    const r = await activateProgram(db, { organizationSlug: slug, terms: TERMS, rewards: [{ milestone: 5, name: "Free grip socks", costCents: 650 }, { milestone: 10, name: "Free private session", costCents: 6000, requiresStaff: true }] });
    expect(r.rewards).toBe(2);
    const p = await one<{ status: string; terms: string }>("select status, terms from loyalty_programs where id = $1", [r.programId]);
    expect(p).toMatchObject({ status: "active", terms: TERMS });
    const rules = (await db.query<{ name: string; milestone_stamps: number; fulfillment_cost_cents: number; requires_staff_fulfillment: boolean }>("select name, milestone_stamps, fulfillment_cost_cents, requires_staff_fulfillment from reward_rules where program_id = $1 order by milestone_stamps", [r.programId])).rows;
    expect(rules).toEqual([
      { name: "Free grip socks", milestone_stamps: 5, fulfillment_cost_cents: 650, requires_staff_fulfillment: false },
      { name: "Free private session", milestone_stamps: 10, fulfillment_cost_cents: 6000, requires_staff_fulfillment: true },
    ]);
  });

  it("will not go live with placeholder terms, an unnamed reward, a second time, or a reward beyond the card", async () => {
    const { activateProgram } = await import("@/modules/organizations/program");
    const slug = await draftOrg();
    await expect(activateProgram(db, { organizationSlug: slug, terms: "Draft terms: set the published program terms before activating, thanks.", rewards: [{ milestone: 5, name: "Socks" }] })).rejects.toThrow(/placeholder/);
    await expect(activateProgram(db, { organizationSlug: slug, terms: TERMS, rewards: [] })).rejects.toThrow();
    await expect(activateProgram(db, { organizationSlug: slug, terms: TERMS, rewards: [{ milestone: 50, name: "Beyond the card" }] })).rejects.toThrow(/beyond the card/);
    await activateProgram(db, { organizationSlug: slug, terms: TERMS, rewards: [{ milestone: 5, name: "Free grip socks" }] });
    await expect(activateProgram(db, { organizationSlug: slug, terms: TERMS, rewards: [{ milestone: 5, name: "Free grip socks" }] })).rejects.toThrow(/already active/);
  });
});
