import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { makeMember, makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { sha256 } from "@/lib/security/crypto";
import { applyOptOut, applySmsStart, recordDeliveryEvent } from "@/modules/notifications/inbound";
import { resolveProviders } from "@/modules/notifications/resolve";
import { resetEnvCache } from "@/config/env";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  for (const k of ["MESSAGING_ENABLED", "RESEND_API_KEY", "EMAIL_FROM_ADDRESS", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID"]) delete process.env[k];
  resetEnvCache();
  await db.close();
});
const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

describe("STOP / opt-out handling", () => {
  it("a STOP sets promotional SMS to opted_out for the matching member and records a hashed suppression", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId, { phone: "+12145550111" });
    const other = await makeMember(db, org.orgId, { phone: "+12145550222" });
    for (const id of [m, other]) await db.query("insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'sms','promotional','opted_in')", [org.orgId, id]);
    expect(await applyOptOut(db, { organizationId: org.orgId, channel: "sms", address: "+12145550111", reason: "stop" })).toEqual({ members: 1 });
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1 and channel='sms'", [m])).status).toBe("opted_out");
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1 and channel='sms'", [other])).status).toBe("opted_in"); // others untouched
    expect(await one("select reason from suppression_lists where organization_id=$1 and channel='sms' and address_hash=$2", [org.orgId, sha256("+12145550111")])).toMatchObject({ reason: "stop" });
  });

  it("is idempotent and creates a preference row when none existed", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId, { phone: "+12145550333" });
    await applyOptOut(db, { organizationId: org.orgId, channel: "sms", address: "+12145550333", reason: "stop" });
    await applyOptOut(db, { organizationId: org.orgId, channel: "sms", address: "+12145550333", reason: "stop" });
    expect((await one<{ n: number }>("select count(*)::int n from suppression_lists where organization_id=$1", [org.orgId])).n).toBe(1);
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1", [m])).status).toBe("opted_out");
  });

  it("is tenant scoped: the same number in another organization is untouched", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    await makeMember(db, a.orgId, { phone: "+12145550444" });
    const mb = await makeMember(db, b.orgId, { phone: "+12145550444" });
    await db.query("insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,'sms','promotional','opted_in')", [b.orgId, mb]);
    await applyOptOut(db, { organizationId: a.orgId, channel: "sms", address: "+12145550444", reason: "stop" });
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1", [mb])).status).toBe("opted_in");
    expect((await one<{ n: number }>("select count(*)::int n from suppression_lists where organization_id=$1", [b.orgId])).n).toBe(0);
  });

  it("email opt-outs match case-insensitively; START lifts only the hard SMS suppression, never re-grants consent", async () => {
    const org = await makeOrg(db);
    const e = await makeMember(db, org.orgId, { email: "Mixed.Case@Example.test" });
    expect((await applyOptOut(db, { organizationId: org.orgId, channel: "email", address: " mixed.case@example.test ", reason: "unsubscribe" })).members).toBe(1);
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1 and channel='email'", [e])).status).toBe("opted_out");

    const s = await makeMember(db, org.orgId, { phone: "+12145550555" });
    await applyOptOut(db, { organizationId: org.orgId, channel: "sms", address: "+12145550555", reason: "stop" });
    await applySmsStart(db, { organizationId: org.orgId, address: "+12145550555" });
    expect((await one<{ n: number }>("select count(*)::int n from suppression_lists where organization_id=$1 and channel='sms'", [org.orgId])).n).toBe(0);
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1 and channel='sms'", [s])).status).toBe("opted_out");
  });
});

describe("delivery events", () => {
  async function notification(orgId: string, memberId: string, channel: "email" | "sms", providerId: string) {
    await db.query(
      `insert into notifications (organization_id, member_id, channel, kind, status, provider, provider_message_id, idempotency_key, sent_at)
       values ($1,$2,$3,'promotional','sent','resend',$4,$5,$6)`, [orgId, memberId, channel, providerId, randomUUID(), NOW.toISOString()]);
  }
  it("marks delivered and failed, only within the organization", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    const m = await makeMember(db, a.orgId);
    await notification(a.orgId, m, "email", "re_d1");
    expect(await recordDeliveryEvent(db, { organizationId: b.orgId, providerMessageId: "re_d1", event: "delivered" })).toEqual({ updated: false });
    expect(await recordDeliveryEvent(db, { organizationId: a.orgId, providerMessageId: "re_d1", event: "delivered" })).toEqual({ updated: true });
    expect((await one<{ status: string }>("select status from notifications where provider_message_id='re_d1'")).status).toBe("delivered");
  });
  it("a bounce or complaint fails the notification and suppresses the address from future promotions", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId, { email: "bounced@example.test" });
    await notification(org.orgId, m, "email", "re_b1");
    await recordDeliveryEvent(db, { organizationId: org.orgId, providerMessageId: "re_b1", event: "bounced" });
    expect((await one<{ status: string }>("select status from notifications where provider_message_id='re_b1'")).status).toBe("failed");
    expect(await one("select reason from suppression_lists where organization_id=$1 and channel='email'", [org.orgId])).toMatchObject({ reason: "bounce" });
    expect((await one<{ status: string }>("select status from communication_preferences where member_id=$1 and channel='email'", [m])).status).toBe("opted_out");
  });
  it("unknown provider ids update nothing", async () => {
    const org = await makeOrg(db);
    expect(await recordDeliveryEvent(db, { organizationId: org.orgId, providerMessageId: "nope", event: "delivered" })).toEqual({ updated: false });
  });
});

describe("provider resolution never goes live by accident", () => {
  const live = async (orgId: string) => {
    for (const p of ["resend", "twilio"]) await db.query("insert into integration_connections (organization_id, provider, mode, status) values ($1,$2,'live','connected') on conflict (organization_id, provider) do update set mode='live', status='connected'", [orgId, p]);
  };
  const setEnv = (on: boolean) => {
    const vars = { MESSAGING_ENABLED: "true", RESEND_API_KEY: "re_k", EMAIL_FROM_ADDRESS: "a@b.test", TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "t", TWILIO_MESSAGING_SERVICE_SID: "MG1" };
    for (const [k, v] of Object.entries(vars)) {
      if (on) process.env[k] = v;
      else delete process.env[k];
    }
    resetEnvCache();
  };

  it("defaults to mocks for every channel", async () => {
    setEnv(false);
    const org = await makeOrg(db);
    const p = await resolveProviders(db, org.orgId);
    expect([p.email.mode, p.sms.mode, p.in_app.mode, p.wallet.mode]).toEqual(["mock", "mock", "mock", "mock"]);
  });
  it("stays mock when connections are live but MESSAGING_ENABLED is off, or when connections are only mock", async () => {
    const org = await makeOrg(db);
    await live(org.orgId);
    setEnv(false);
    process.env.RESEND_API_KEY = "re_k"; resetEnvCache();
    expect((await resolveProviders(db, org.orgId)).email.mode).toBe("mock");
    setEnv(true);
    const mockOrg = await makeOrg(db);
    expect((await resolveProviders(db, mockOrg.orgId)).email.mode).toBe("mock"); // no live connection row
  });
  it("goes live only when the switch, the connection and the credentials all exist", async () => {
    const org = await makeOrg(db);
    await live(org.orgId);
    setEnv(true);
    const p = await resolveProviders(db, org.orgId);
    expect(p.email).toMatchObject({ mode: "live", name: "resend" });
    expect(p.sms).toMatchObject({ mode: "live", name: "twilio" });
    expect(p.in_app.mode).toBe("mock");
    delete process.env.RESEND_API_KEY; resetEnvCache();
    expect((await resolveProviders(db, org.orgId)).email.mode).toBe("mock"); // missing credential => mock
  });
});
