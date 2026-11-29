import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attendMany, book, enrolled, makeClass, makeMember, makeOrg, makeUser, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { addHours } from "@/lib/time";
import { createCampaign } from "@/modules/campaigns/service";
import { processAttendanceEvent } from "@/modules/loyalty/service";
import { encryptJson } from "@/lib/security/crypto";

let db: Database;
let A: TestOrg;
let B: TestOrg;
let memberA1: string, memberA2: string, memberB1: string;
let campaignA: string, campaignB: string;
let classA2: string; // a class at studio 2 of org A

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);
  memberA1 = await makeMember(db, A.orgId);
  memberA2 = await makeMember(db, A.orgId);
  memberB1 = await makeMember(db, B.orgId);
  for (const [org, m] of [[A, memberA1], [A, memberA2], [B, memberB1]] as const) {
    await enrolled(db, org.orgId, m);
    for (const id of await attendMany(db, { orgId: org.orgId, memberId: m, locId: org.locId, count: 5 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: org.orgId, attendanceEventId: id, now: NOW }));
  }
  campaignA = await db.transaction((tx) => createCampaign(tx, { organizationId: A.orgId, name: "A", objective: "win_back" }));
  campaignB = await db.transaction((tx) => createCampaign(tx, { organizationId: B.orgId, name: "B", objective: "win_back" }));
  classA2 = await makeClass(db, A.orgId, A.locId2);
  await makeClass(db, A.orgId, A.locId);
  await db.query("insert into integration_connections (organization_id, provider, mode, status, config_encrypted) values ($1,'resend','live','connected',$2)", [A.orgId, encryptJson({ apiKey: "re_secret" })]);
});
afterAll(async () => db.close());

const staff = (userId: string): Actor => ({ kind: "staff", userId });
const member = (memberId: string): Actor => ({ kind: "member", memberId });
const rows = async (actor: Actor, sql: string, params: unknown[] = []) => withActor(db, actor, async (tx) => (await tx.query(sql, params)).rows);
const count = async (actor: Actor, table: string, where = "true", params: unknown[] = []) =>
  (await rows(actor, `select count(*)::int n from ${table} where ${where}`, params))[0] as { n: number };
const denied = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "42501" });
/** A write is blocked either by a missing GRANT (permission denied) or by RLS filtering it to zero rows. */
const blocked = async (p: Promise<unknown>) => {
  try {
    expect(await p).toEqual([]);
  } catch (e) {
    expect((e as { code?: string }).code).toBe("42501");
  }
};

describe("cross-tenant isolation (staff)", () => {
  const tables = ["members", "loyalty_accounts", "loyalty_ledger", "issued_rewards", "campaigns", "locations", "classes", "reservations", "attendance_events", "audit_logs", "reward_rules", "notification_templates"];

  it.each(tables)("an owner of org A sees none of org B's rows in %s", async (t) => {
    const own = (await count(staff(A.users.owner), t, "organization_id = $1", [A.orgId])).n;
    const other = (await count(staff(A.users.owner), t, "organization_id = $1", [B.orgId])).n;
    expect(other).toBe(0);
    if (!["audit_logs", "notification_templates"].includes(t)) expect(own).toBeGreaterThan(0); // not a vacuous pass
  });

  it("staff cannot insert, update or delete across tenants", async () => {
    const owner = staff(A.users.owner);
    await denied(rows(owner, "insert into members (organization_id, source, external_id, first_name) values ($1,'x','intruder','Eve')", [B.orgId]));
    expect(await rows(owner, "update members set first_name = 'pwned' where id = $1 returning id", [memberB1])).toEqual([]);
    expect(await rows(owner, "delete from campaigns where id = $1 returning id", [campaignB])).toEqual([]);
    expect(await rows(owner, "update loyalty_programs set name = 'pwned' where organization_id = $1 returning id", [B.orgId])).toEqual([]);
    expect(await rows(owner, "update organizations set name = 'pwned' where id = $1 returning id", [B.orgId])).toEqual([]);
    expect((await db.query<{ first_name: string }>("select first_name from members where id=$1", [memberB1])).rows[0].first_name).not.toBe("pwned");
  });

  it("staff cannot move their own rows into another tenant", async () => {
    await denied(rows(staff(A.users.owner), "update members set organization_id = $2 where id = $1", [memberA1, B.orgId]));
  });

  it("a user who is staff in two organizations only has the role they hold in each", async () => {
    const dual = await makeUser(db, A.orgId, "owner");
    await db.query("insert into organization_memberships (organization_id, user_id, role) values ($1,$2,'analyst')", [B.orgId, dual]);
    expect((await count(staff(dual), "members", "organization_id = $1", [A.orgId])).n).toBeGreaterThan(0);
    expect(await rows(staff(dual), "update campaigns set name = 'x' where id = $1 returning id", [campaignA])).toHaveLength(1); // owner of A
    expect((await count(staff(dual), "campaigns", "organization_id = $1", [B.orgId])).n).toBe(1); // analyst of B can read
    expect(await rows(staff(dual), "update campaigns set name = 'x' where id = $1 returning id", [campaignB])).toEqual([]); // but not write
  });

  it("a deactivated membership loses all access", async () => {
    const gone = await makeUser(db, A.orgId, "owner");
    await db.query("update organization_memberships set is_active = false where user_id = $1", [gone]);
    expect((await count(staff(gone), "members")).n).toBe(0);
  });

  it("a user with no membership sees nothing", async () => {
    const orphan = randomUUID();
    await db.query("insert into auth.users (id, email) values ($1,'orphan@t.test')", [orphan]);
    await db.query("insert into staff_users (id, email, full_name) values ($1,'orphan@t.test','Orphan')", [orphan]);
    for (const t of ["members", "campaigns", "loyalty_accounts", "organizations"]) expect((await count(staff(orphan), t)).n).toBe(0);
  });
});

describe("role permissions", () => {
  it("unauthorized staff cannot modify rewards: only owners/admins edit rules and programs", async () => {
    for (const [role, uid] of [["front_desk", A.users.frontDeskA], ["analyst", A.users.analyst], ["studio_manager", A.users.manager]] as const) {
      await blocked(rows(staff(uid), "update reward_rules set name = 'free everything' where organization_id = $1 returning id", [A.orgId]));
      void role;
      await denied(rows(staff(uid), "insert into reward_rules (organization_id, program_id, name, reward_type, milestone_stamps) values ($1,$2,'x','custom',1)", [A.orgId, A.programId]));
    }
    expect(await rows(staff(A.users.owner), "update reward_rules set description = 'ok' where id = $1 returning id", [A.socksRuleId])).toHaveLength(1);
  });

  it("analysts are strictly read-only across the product", async () => {
    const an = staff(A.users.analyst);
    expect((await count(an, "members")).n).toBeGreaterThan(0);
    expect(await rows(an, "update members set excluded = true where organization_id = $1 returning id", [A.orgId])).toEqual([]);
    expect(await rows(an, "update issued_rewards set status = 'voided' where organization_id = $1 returning id", [A.orgId])).toEqual([]);
    await denied(rows(an, "insert into campaigns (organization_id, name, objective) values ($1,'x','custom')", [A.orgId]));
    await denied(rows(an, "insert into audit_logs (organization_id, actor_type, action) values ($1,'staff','x')", [A.orgId]));
  });

  it("front desk can redeem but cannot see campaigns, consent, risk or purchases", async () => {
    const fd = staff(A.users.frontDeskA);
    expect((await count(fd, "issued_rewards")).n).toBeGreaterThan(0);
    expect((await count(fd, "members")).n).toBeGreaterThan(0);
    for (const t of ["campaigns", "campaign_recipients", "communication_preferences", "member_risk_snapshots", "purchase_records", "revenue_events", "audit_logs", "notifications"])
      expect((await count(fd, t)).n, t).toBe(0);
    await denied(rows(fd, "insert into campaigns (organization_id, name, objective) values ($1,'x','custom')", [A.orgId]));
    await denied(rows(fd, "insert into staff_adjustments (organization_id, account_id, member_id, staff_user_id, stamps_delta, reason) select organization_id, id, member_id, $2, 5, 'free stamps' from loyalty_accounts where organization_id = $1 limit 1", [A.orgId, A.users.frontDeskA]));
  });

  it("studio managers see only their assigned studio's classes; owners see all", async () => {
    const mgr = staff(A.users.manager); // assigned to A.locId only
    expect((await count(mgr, "classes", "location_id = $1", [A.locId])).n).toBeGreaterThan(0);
    expect((await count(mgr, "classes", "location_id = $1", [A.locId2])).n).toBe(0);
    expect((await count(staff(A.users.owner), "classes", "location_id = $1", [A.locId2])).n).toBeGreaterThan(0);
    expect(classA2).toBeTruthy();
  });

  it("front desk cannot redeem at a studio they are not assigned to", async () => {
    await denied(rows(staff(A.users.frontDeskA), `insert into reward_redemptions (organization_id, issued_reward_id, member_id, reward_rule_id, location_id, staff_user_id, method)
       select organization_id, id, member_id, reward_rule_id, $2, $3, 'manual' from issued_rewards where organization_id = $1 limit 1`, [A.orgId, A.locId2, A.users.frontDeskA]));
  });

  it("staff cannot forge an audit record as another user, and audit rows are immutable", async () => {
    await denied(rows(staff(A.users.owner), "insert into audit_logs (organization_id, actor_type, actor_user_id, action) values ($1,'staff',$2,'forged')", [A.orgId, A.users.analyst]));
    await rows(staff(A.users.owner), "insert into audit_logs (organization_id, actor_type, actor_user_id, action) values ($1,'staff',$2,'real')", [A.orgId, A.users.owner]);
    await expect(db.query("update audit_logs set action = 'tampered' where organization_id = $1", [A.orgId])).rejects.toThrow(/append-only/);
    await expect(db.query("delete from audit_logs where organization_id = $1", [A.orgId])).rejects.toThrow(/append-only/);
  });

  it("encrypted integration credentials are unreadable even by the organization owner", async () => {
    await denied(rows(staff(A.users.owner), "select config_encrypted from integration_connections where organization_id = $1", [A.orgId]));
    const safe = await rows(staff(A.users.owner), "select id, provider, mode, status from integration_connections where organization_id = $1", [A.orgId]);
    expect(safe).toHaveLength(1);
    expect(JSON.stringify(safe)).not.toMatch(/re_secret|v1\./);
    expect(await rows(staff(A.users.frontDeskA), "select id from integration_connections")).toEqual([]); // RLS filters every row
  });

  it("only owners and admins manage staff memberships", async () => {
    await denied(rows(staff(A.users.manager), "insert into organization_memberships (organization_id, user_id, role) values ($1,$2,'owner')", [A.orgId, A.users.analyst]));
    expect(await rows(staff(A.users.manager), "update organization_memberships set role = 'owner' where user_id = $1 returning id", [A.users.manager])).toEqual([]); // no self-promotion
  });
});

describe("members only reach their own data", () => {
  it("a member reads only their own account, ledger, rewards and redemptions", async () => {
    const me = member(memberA1);
    for (const [table, col] of [["loyalty_accounts", "member_id"], ["loyalty_ledger", "member_id"], ["issued_rewards", "member_id"]] as const) {
      const mine = (await count(me, table, `${col} = $1`, [memberA1])).n;
      const theirs = (await count(me, table, `${col} <> $1`, [memberA1])).n;
      expect(mine, table).toBeGreaterThan(0);
      expect(theirs, table).toBe(0);
    }
  });

  it("a member cannot read another member's profile, even in the same organization", async () => {
    const me = member(memberA1);
    expect((await rows(me, "select id from members")).map((r) => (r as { id: string }).id)).toEqual([memberA1]);
    expect(await rows(me, "select * from members where id = $1", [memberA2])).toEqual([]);
    expect(await rows(me, "select * from members where organization_id = $1", [B.orgId])).toEqual([]);
  });

  it("a member cannot edit or redeem rewards or change their own balance", async () => {
    const me = member(memberA1);
    await blocked(rows(me, "update issued_rewards set status = 'redeemed' where member_id = $1 returning id", [memberA1]));
    await denied(rows(me, "insert into loyalty_ledger (organization_id, account_id, member_id, entry_type, stamps, source_event_id, lifetime_after) select organization_id, id, member_id, 'adjustment', 50, 'forge', 55 from loyalty_accounts where member_id = $1", [memberA1]));
    await blocked(rows(me, "update loyalty_accounts set lifetime_stamps = 999 where member_id = $1 returning id", [memberA1]));
    await blocked(rows(me, "update members set excluded = false, email = 'evil@x.test' where id = $1 returning id", [memberA1]));
    const acct = (await db.query<{ lifetime_stamps: number }>("select lifetime_stamps from loyalty_accounts where member_id=$1", [memberA1])).rows[0];
    expect(acct.lifetime_stamps).toBe(5); // unchanged
  });

  it("a member can manage their own consent but never another member's", async () => {
    const me = member(memberA1);
    await rows(me, "insert into communication_preferences (organization_id, member_id, channel, category, status, source) values ($1,$2,'email','promotional','opted_in','self') on conflict (organization_id, member_id, channel, category) do update set status = excluded.status", [A.orgId, memberA1]);
    await rows(me, "update communication_preferences set status = 'opted_out' where member_id = $1 and channel = 'email' and category = 'promotional'", [memberA1]);
    expect((await rows(me, "select status from communication_preferences where member_id = $1", [memberA1]))).toEqual([{ status: "opted_out" }]);
    await denied(rows(me, "insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'sms','promotional','opted_in')", [A.orgId, memberA2]));
    await denied(rows(me, "insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'sms','promotional','opted_in')", [B.orgId, memberA1]));
  });

  it("members cannot read staff-side or business data", async () => {
    const me = member(memberA1);
    for (const t of ["campaigns", "audit_logs", "revenue_events", "member_risk_snapshots", "staff_users", "organization_memberships", "scheduled_jobs", "campaign_recipients", "experiment_assignments"])
      expect((await count(me, t)).n, t).toBe(0);
    expect(await rows(me, "select id from integration_connections")).toEqual([]);
  });

  it("a member sees their own organization's catalogue but not another organization's", async () => {
    const me = member(memberA1);
    expect((await count(me, "reward_rules")).n).toBeGreaterThan(0);
    expect((await count(me, "reward_rules", "organization_id = $1", [B.orgId])).n).toBe(0);
    expect((await count(me, "classes", "organization_id = $1", [B.orgId])).n).toBe(0);
  });
});

describe("unauthenticated and malformed access", () => {
  it("the anon role cannot read or write any application table", async () => {
    for (const t of ["members", "loyalty_accounts", "organizations", "issued_rewards", "classes"]) {
      await expect(db.transaction(async (tx) => { await tx.query("set local role anon"); return tx.query(`select 1 from ${t} limit 1`); })).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("an actor id that matches no user or member yields no rows", async () => {
    expect((await count(staff(randomUUID()), "members")).n).toBe(0);
    expect((await count(member(randomUUID()), "loyalty_accounts")).n).toBe(0);
  });

  it("RLS context does not leak between transactions on a pooled connection", async () => {
    await rows(staff(A.users.owner), "select 1");
    const after = (await db.query<{ n: number }>("select count(*)::int n from members")).rows[0].n; // system context sees everything
    expect(after).toBeGreaterThan(2);
    expect((await count(member(memberB1), "members")).n).toBe(1);
  });
});

describe("sanity: seeded data is isolated by construction", () => {
  it("both tenants have data (the isolation tests above are not vacuous)", async () => {
    const r = (await db.query<{ org: string; n: number }>("select organization_id as org, count(*)::int n from loyalty_ledger group by 1")).rows;
    expect(r.map((x) => x.org).sort()).toEqual([A.orgId, B.orgId].sort());
    expect(book).toBeDefined();
    expect(addHours(NOW, 1)).toBeInstanceOf(Date);
  });
});
