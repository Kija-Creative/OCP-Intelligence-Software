import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attendMany, enrolled, makeMember, makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { sha256 } from "@/lib/security/crypto";
import { bootstrapOrganization } from "@/modules/organizations/bootstrap";
import { eraseMemberData, exportMemberData } from "@/modules/organizations/privacy";
import { processAttendanceEvent } from "@/modules/loyalty/service";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

async function authUser(email: string) {
  const id = randomUUID();
  await db.query("insert into auth.users (id, email) values ($1,$2)", [id, email]);
  return id;
}

describe("organization bootstrap (tenant onboarding)", () => {
  it("creates an isolated, inert tenant with safe defaults and the owner linked", async () => {
    const owner = await authUser("new.owner@example.test");
    const { organizationId, programId } = await bootstrapOrganization(db, { slug: "studio-two", name: "Studio Two", ownerUserId: owner, ownerEmail: "new.owner@example.test", ownerName: "New Owner" });
    expect(await one("select slug, is_demo, status from organizations where id=$1", [organizationId])).toEqual({ slug: "studio-two", is_demo: false, status: "active" });
    expect(await one("select promotional_sending_enabled, timezone from organization_settings where organization_id=$1", [organizationId])).toEqual({ promotional_sending_enabled: false, timezone: "America/Chicago" });
    expect(await one("select role, is_active from organization_memberships where organization_id=$1", [organizationId])).toEqual({ role: "owner", is_active: true });
    expect(await one("select status from loyalty_programs where id=$1", [programId])).toEqual({ status: "draft" }); // never auto-activated
    const conns = (await db.query<{ mode: string; status: string }>("select mode, status from integration_connections where organization_id=$1", [organizationId])).rows;
    expect(conns).toHaveLength(6);
    expect(conns.every((c) => c.mode === "mock" && c.status === "disabled")).toBe(true); // nothing live
    expect((await one<{ n: number }>("select count(*)::int n from members where organization_id=$1", [organizationId])).n).toBe(0); // no data, no demo seed
    expect((await one<{ n: number }>("select count(*)::int n from notification_templates where organization_id=$1", [organizationId])).n).toBeGreaterThan(0);
    expect(await one("select action from audit_logs where organization_id=$1", [organizationId])).toEqual({ action: "organization.bootstrapped" });
  });

  it("the new owner can see their tenant and nobody else's (RLS)", async () => {
    const o1 = await authUser("o1@example.test");
    const o2 = await authUser("o2@example.test");
    const a = await bootstrapOrganization(db, { slug: "tenant-a", name: "Tenant A", ownerUserId: o1, ownerEmail: "o1@example.test", ownerName: "A" });
    const b = await bootstrapOrganization(db, { slug: "tenant-b", name: "Tenant B", ownerUserId: o2, ownerEmail: "o2@example.test", ownerName: "B" });
    const seen = await withActor(db, { kind: "staff", userId: o1 }, async (tx) => (await tx.query<{ id: string }>("select id from organizations")).rows.map((r) => r.id));
    expect(seen).toEqual([a.organizationId]);
    expect(seen).not.toContain(b.organizationId);
  });

  it("rejects duplicate slugs, invalid slugs, bad time zones and malformed owner ids", async () => {
    const owner = await authUser("dup@example.test");
    await bootstrapOrganization(db, { slug: "dup-slug", name: "Dup", ownerUserId: owner, ownerEmail: "dup@example.test", ownerName: "D" });
    await expect(bootstrapOrganization(db, { slug: "dup-slug", name: "Dup 2", ownerUserId: owner, ownerEmail: "dup@example.test", ownerName: "D" })).rejects.toThrow(/already exists/);
    await expect(bootstrapOrganization(db, { slug: "Bad Slug!", name: "X", ownerUserId: owner, ownerEmail: "dup@example.test", ownerName: "D" })).rejects.toThrow();
    await expect(bootstrapOrganization(db, { slug: "tz-bad", name: "X", timezone: "Mars/Phobos", ownerUserId: owner, ownerEmail: "dup@example.test", ownerName: "D" })).rejects.toThrow(/time zone/);
    await expect(bootstrapOrganization(db, { slug: "id-bad", name: "X", ownerUserId: "not-a-uuid", ownerEmail: "dup@example.test", ownerName: "D" })).rejects.toThrow();
    expect((await one<{ n: number }>("select count(*)::int n from organizations where slug in ('tz-bad','id-bad')")).n).toBe(0); // failed bootstraps leave nothing behind
  });
});

describe("personal data export and erasure", () => {
  async function fixture() {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId, { first: "Ava", email: "ava.private@example.test", phone: "+12145550999" });
    await enrolled(db, org.orgId, m);
    for (const id of await attendMany(db, { orgId: org.orgId, memberId: m, locId: org.locId, count: 5 })) await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: org.orgId, attendanceEventId: id, now: NOW }));
    await db.query("insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'email','promotional','opted_in')", [org.orgId, m]);
    return { org, m };
  }
  const actor = (org: { users: { owner: string } }) => ({ kind: "staff" as const, userId: org.users.owner });

  it("exports everything held about the member, scoped to the organization, and audits it", async () => {
    const { org, m } = await fixture();
    const out = (await exportMemberData(db, { organizationId: org.orgId, memberId: m, actor: actor(org) }))!;
    expect(out.member).toMatchObject({ first_name: "Ava", email: "ava.private@example.test" });
    expect(out.tables.loyalty_ledger).toHaveLength(5);
    expect(out.tables.attendance_events).toHaveLength(5);
    expect(out.tables.issued_rewards).toHaveLength(1);
    expect(out.tables.communication_preferences).toHaveLength(1);
    expect(await one("select action from audit_logs where organization_id=$1 and action='privacy.export'", [org.orgId])).toBeTruthy();
    const other = await makeOrg(db);
    expect(await exportMemberData(db, { organizationId: other.orgId, memberId: m, actor: actor(other) })).toBeNull(); // another tenant cannot export this member
  });

  it("erasure anonymises the person but keeps history consistent, and keeps them suppressed", async () => {
    const { org, m } = await fixture();
    expect(await eraseMemberData(db, { organizationId: org.orgId, memberId: m, actor: actor(org), reason: "Member request" })).toEqual({ erased: true });
    expect(await one("select first_name, last_name, email, phone, excluded, status from members where id=$1", [m])).toEqual({ first_name: "Erased", last_name: "Member", email: null, phone: null, excluded: true, status: "inactive" });
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1", [m])).status).toBe("opted_out");
    expect((await one<{ status: string }>("select status from loyalty_accounts where member_id=$1", [m])).status).toBe("closed");
    expect((await one<{ n: number }>("select count(*)::int n from issued_rewards where member_id=$1 and status='available'", [m])).n).toBe(0);
    expect((await one<{ n: number }>("select count(*)::int n from loyalty_ledger where member_id=$1", [m])).n).toBe(5); // append-only history intact
    for (const [ch, addr] of [["email", "ava.private@example.test"], ["sms", "+12145550999"]] as const)
      expect(await one("select reason from suppression_lists where organization_id=$1 and channel=$2 and address_hash=$3", [org.orgId, ch, sha256(addr)])).toEqual({ reason: "manual" });
    expect(await one("select metadata from audit_logs where organization_id=$1 and action='privacy.erase'", [org.orgId])).toMatchObject({ metadata: { reason: "Member request" } });
    const exported = JSON.stringify(await exportMemberData(db, { organizationId: org.orgId, memberId: m, actor: actor(org) }));
    expect(exported).not.toContain("ava.private@example.test");
  });

  it("requires a reason, and cannot erase a member of another tenant", async () => {
    const { org, m } = await fixture();
    await expect(eraseMemberData(db, { organizationId: org.orgId, memberId: m, actor: actor(org), reason: " " })).rejects.toThrow(/reason/);
    const other = await makeOrg(db);
    expect(await eraseMemberData(db, { organizationId: other.orgId, memberId: m, actor: actor(other), reason: "wrong tenant" })).toEqual({ erased: false });
    expect((await one<{ first_name: string }>("select first_name from members where id=$1", [m])).first_name).toBe("Ava");
  });
});
