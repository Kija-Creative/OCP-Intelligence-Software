import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../helpers/db";
import { makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { sha256, signToken } from "@/lib/security/crypto";
import { loadMemberContexts } from "@/modules/campaigns/context";
import { resetRateLimits } from "@/lib/security/rate-limit";
import { confirmUnsubscribeAction } from "@/app/(public)/u/[token]/actions";
import { loadUnsubscribeContext, optInMember, promotionalStatus, readUnsubscribeToken, unsubscribeMember, unsubscribeWithToken } from "@/modules/notifications/consent";

let db: Database;
/** Client address the mocked request headers report (the public action rate-limits by it). */
let clientIp = "203.0.113.10";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": `${clientIp}, 10.0.0.1` }) }));
vi.mock("@/lib/database", async (orig) => ({ ...(await orig<typeof import("@/lib/database")>()), getDb: async () => db }));
vi.mock("@/lib/demo", () => ({ ensureDemoReady: async () => undefined }));

let A: TestOrg;
let B: TestOrg;
beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);
});
afterAll(async () => db.close());

const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const token = (m: string, o: string, ch: string, ttl = 3600, purpose = "unsubscribe") => signToken({ m, o, ch }, purpose, ttl, NOW);

async function setPref(orgId: string, memberId: string, channel: string, category: string, status: string) {
  await db.query(
    `insert into communication_preferences (organization_id, member_id, channel, category, status) values ($1,$2,$3,$4,$5)
     on conflict (organization_id, member_id, channel, category) do update set status = excluded.status`, [orgId, memberId, channel, category, status]);
}
const suppressionCount = async (orgId: string, hash: string) =>
  (await rows<{ n: number }>("select count(*)::int n from suppression_lists where organization_id = $1 and address_hash = $2", [orgId, hash]))[0].n;
const auditCount = async (orgId: string, memberId: string, action: string) =>
  (await rows<{ n: number }>("select count(*)::int n from audit_logs where organization_id = $1 and entity_id = $2 and action = $3", [orgId, memberId, action]))[0].n;

describe("unsubscribe via signed token", () => {
  it("opts the member out of promotional email, writes a hashed suppression row for the CURRENT address, and audits it", async () => {
    const m = await makeMember(db, A.orgId, { email: "Jane.Doe@Example.test" });
    await setPref(A.orgId, m, "email", "promotional", "opted_in");
    const res = await unsubscribeWithToken(db, token(m, A.orgId, "email"), NOW);
    expect(res).toMatchObject({ status: "unsubscribed", changed: true, suppressionCreated: true, channel: "email" });
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("opted_out");
    // hash of the lower-cased address (matches the eligibility engine's lookup), never the plain address
    expect(await suppressionCount(A.orgId, sha256("jane.doe@example.test"))).toBe(1);
    const stored = await rows<{ address_hash: string; reason: string }>("select address_hash, reason from suppression_lists where organization_id = $1", [A.orgId]);
    expect(JSON.stringify(stored)).not.toContain("example.test");
    expect(stored.find((s) => s.address_hash === sha256("jane.doe@example.test"))?.reason).toBe("unsubscribe");
    expect(await auditCount(A.orgId, m, "consent.unsubscribed")).toBe(1);
    const log = await rows<{ metadata: Record<string, unknown>; actor_type: string }>("select metadata, actor_type from audit_logs where entity_id = $1 and action = 'consent.unsubscribed'", [m]);
    expect(log[0].actor_type).toBe("system");
    expect(JSON.stringify(log[0].metadata)).not.toContain("example.test"); // no contact details in the audit trail
  });

  it("is idempotent: repeating changes nothing, creates no duplicate rows and no extra audit entries", async () => {
    const m = await makeMember(db, A.orgId, { email: "repeat@example.test" });
    await setPref(A.orgId, m, "email", "promotional", "opted_in");
    const t = token(m, A.orgId, "email");
    await unsubscribeWithToken(db, t, NOW);
    const again = await unsubscribeWithToken(db, t, NOW);
    expect(again).toMatchObject({ status: "unsubscribed", changed: false, suppressionCreated: false });
    expect(await suppressionCount(A.orgId, sha256("repeat@example.test"))).toBe(1);
    expect(await auditCount(A.orgId, m, "consent.unsubscribed")).toBe(1);
    const prefRows = await rows("select 1 from communication_preferences where member_id = $1 and channel = 'email' and category = 'promotional'", [m]);
    expect(prefRows).toHaveLength(1);
  });

  it("works for a member who never had a preference row (unknown -> opted_out) and for SMS using the phone hash", async () => {
    const m = await makeMember(db, A.orgId, { email: "norow@example.test", phone: "+12145550177" });
    expect(await promotionalStatus(db, A.orgId, m, "sms")).toBe("unknown");
    const res = await unsubscribeWithToken(db, token(m, A.orgId, "sms"), NOW);
    expect(res).toMatchObject({ status: "unsubscribed", suppressionCreated: true });
    expect(await promotionalStatus(db, A.orgId, m, "sms")).toBe("opted_out");
    expect(await suppressionCount(A.orgId, sha256("+12145550177"))).toBe(1);
    // the email channel was not part of this token
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("unknown");
    expect(await suppressionCount(A.orgId, sha256("norow@example.test"))).toBe(0);
  });

  it("leaves other members and the member's TRANSACTIONAL preference untouched", async () => {
    const m = await makeMember(db, A.orgId, { email: "target@example.test" });
    const other = await makeMember(db, A.orgId, { email: "bystander@example.test" });
    for (const id of [m, other]) {
      await setPref(A.orgId, id, "email", "promotional", "opted_in");
      await setPref(A.orgId, id, "email", "transactional", "opted_in");
    }
    await unsubscribeWithToken(db, token(m, A.orgId, "email"), NOW);
    expect(await promotionalStatus(db, A.orgId, other, "email")).toBe("opted_in");
    expect(await suppressionCount(A.orgId, sha256("bystander@example.test"))).toBe(0);
    const tx = await rows<{ status: string }>("select status from communication_preferences where member_id = $1 and channel = 'email' and category = 'transactional'", [m]);
    expect(tx[0].status).toBe("opted_in");
    // the opt-out is visible to the eligibility engine
    const ctx = (await loadMemberContexts(db, { organizationId: A.orgId, now: NOW, memberIds: [m] }))[0];
    expect(ctx.consent.email).toBe("opted_out");
    expect(ctx.suppressed.email).toBe(true);
  });

  it("rejects tampered, expired, malformed and wrong-purpose tokens without touching any data", async () => {
    const m = await makeMember(db, A.orgId, { email: "safe@example.test" });
    await setPref(A.orgId, m, "email", "promotional", "opted_in");
    const good = token(m, A.orgId, "email");
    const [body, sig] = good.split(".");
    const tampered = `${Buffer.from(JSON.stringify({ m, o: B.orgId, ch: "email", p: "unsubscribe", exp: 9999999999 })).toString("base64url")}.${sig}`;
    expect(await unsubscribeWithToken(db, tampered, NOW)).toMatchObject({ status: "invalid_token", reason: "bad_signature" });
    expect(await unsubscribeWithToken(db, `${body}.AAAA`, NOW)).toMatchObject({ status: "invalid_token" });
    expect(await unsubscribeWithToken(db, "not-a-token", NOW)).toMatchObject({ status: "invalid_token", reason: "malformed" });
    expect(await unsubscribeWithToken(db, "", NOW)).toMatchObject({ status: "invalid_token", reason: "malformed" });
    expect(await unsubscribeWithToken(db, token(m, A.orgId, "email", 60), new Date(NOW.getTime() + 3600_000))).toMatchObject({ status: "invalid_token", reason: "expired" });
    expect(await unsubscribeWithToken(db, token(m, A.orgId, "email", 3600, "member-link"), NOW)).toMatchObject({ status: "invalid_token", reason: "bad_signature" }); // keys are purpose-bound
    // correctly signed but structurally wrong payloads
    expect(await unsubscribeWithToken(db, signToken({ m: "nope", o: A.orgId, ch: "email" }, "unsubscribe", 60, NOW), NOW)).toMatchObject({ status: "invalid_token", reason: "bad_payload" });
    expect(await unsubscribeWithToken(db, signToken({ m, o: A.orgId, ch: "fax" }, "unsubscribe", 60, NOW), NOW)).toMatchObject({ status: "invalid_token", reason: "bad_payload" });
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("opted_in");
    expect(await suppressionCount(A.orgId, sha256("safe@example.test"))).toBe(0);
  });

  it("is tenant-isolated: a token naming org B cannot unsubscribe a member of org A", async () => {
    const mA = await makeMember(db, A.orgId, { email: "tenant.a@example.test" });
    await setPref(A.orgId, mA, "email", "promotional", "opted_in");
    // correctly signed, but the (org, member) pair does not exist together
    const res = await unsubscribeWithToken(db, token(mA, B.orgId, "email"), NOW);
    expect(res).toEqual({ status: "member_not_found" });
    expect(await promotionalStatus(db, A.orgId, mA, "email")).toBe("opted_in");
    expect(await suppressionCount(A.orgId, sha256("tenant.a@example.test"))).toBe(0);
    expect(await suppressionCount(B.orgId, sha256("tenant.a@example.test"))).toBe(0);
    expect(await rows("select 1 from communication_preferences where organization_id = $1 and member_id = $2", [B.orgId, mA])).toHaveLength(0);
  });

  it("readUnsubscribeToken parses a valid token and reports the reason for a bad one", () => {
    const m = "11111111-1111-4111-8111-111111111111";
    const o = "22222222-2222-4222-8222-222222222222";
    expect(readUnsubscribeToken(token(m, o, "sms"), NOW)).toEqual({ ok: true, payload: expect.objectContaining({ m, o, ch: "sms" }) });
    expect(readUnsubscribeToken("a.b.c", NOW)).toMatchObject({ ok: false, reason: "malformed" });
    expect(readUnsubscribeToken("x".repeat(5000), NOW)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("unsubscribeMember reports a missing member and never creates rows for it", async () => {
    const ghost = "33333333-3333-4333-8333-333333333333";
    expect(await unsubscribeMember(db, { organizationId: A.orgId, memberId: ghost, channel: "email" })).toEqual({ status: "member_not_found" });
    expect(await rows("select 1 from communication_preferences where member_id = $1", [ghost])).toHaveLength(0);
  });
});

describe("explicit opt-in", () => {
  it("records consent with its source and consent-text version, idempotently", async () => {
    const m = await makeMember(db, A.orgId, { email: "optin@example.test" });
    const a = await optInMember(db, { organizationId: A.orgId, memberId: m, channel: "email", source: "member_portal", consentTextVersion: "v2" });
    expect(a).toMatchObject({ status: "opted_in", changed: true, blockedByHardSuppression: false });
    const b = await optInMember(db, { organizationId: A.orgId, memberId: m, channel: "email", source: "member_portal", consentTextVersion: "v2" });
    expect(b).toMatchObject({ changed: false });
    const row = (await rows<{ status: string; source: string; consent_text_version: string }>(
      "select status, source, consent_text_version from communication_preferences where member_id = $1 and channel = 'email' and category = 'promotional'", [m]))[0];
    expect(row).toEqual({ status: "opted_in", source: "member_portal", consent_text_version: "v2" });
    expect(await auditCount(A.orgId, m, "consent.opted_in")).toBe(1);
  });

  it("re-opting-in lifts the member's own unsubscribe suppression but never a complaint/bounce suppression", async () => {
    const m = await makeMember(db, A.orgId, { email: "comeback@example.test" });
    await unsubscribeMember(db, { organizationId: A.orgId, memberId: m, channel: "email" });
    expect(await suppressionCount(A.orgId, sha256("comeback@example.test"))).toBe(1);
    const back = await optInMember(db, { organizationId: A.orgId, memberId: m, channel: "email", source: "member_portal" });
    expect(back).toMatchObject({ suppressionCleared: true, blockedByHardSuppression: false });
    expect(await suppressionCount(A.orgId, sha256("comeback@example.test"))).toBe(0);

    const spam = await makeMember(db, A.orgId, { email: "complained@example.test" });
    await db.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'complaint')", [A.orgId, sha256("complained@example.test")]);
    const blocked = await optInMember(db, { organizationId: A.orgId, memberId: spam, channel: "email", source: "member_portal" });
    expect(blocked).toMatchObject({ status: "opted_in", suppressionCleared: false, blockedByHardSuppression: true });
    expect(await suppressionCount(A.orgId, sha256("complained@example.test"))).toBe(1);
    const ctx = (await loadMemberContexts(db, { organizationId: A.orgId, now: NOW, memberIds: [spam] }))[0];
    expect(ctx.suppressed.email).toBe(true); // the engine still refuses to message them
  });

  it("does not cross tenants", async () => {
    const mA = await makeMember(db, A.orgId);
    expect(await optInMember(db, { organizationId: B.orgId, memberId: mA, channel: "email", source: "member_portal" })).toEqual({ status: "member_not_found" });
    expect(await promotionalStatus(db, A.orgId, mA, "email")).toBe("unknown");
  });
});

describe("public unsubscribe page action (POST only, rate limited)", () => {
  beforeEach(() => resetRateLimits());
  const digestOf = async (p: Promise<unknown>) => {
    try { await p; } catch (e) { return String((e as { digest?: string }).digest ?? ""); }
    return "";
  };

  it("a valid token unsubscribes, then redirects to the confirmation state", async () => {
    const m = await makeMember(db, A.orgId, { email: "post.me@example.test" });
    await setPref(A.orgId, m, "email", "promotional", "opted_in");
    // nothing happens until the action (the POST) runs: rendering the page only READS
    const t = readUnsubscribeToken(token(m, A.orgId, "email"), NOW);
    expect(t.ok).toBe(true);
    if (t.ok) expect(await loadUnsubscribeContext(db, t.payload)).toMatchObject({ alreadyOptedOut: false });
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("opted_in");

    const live = signToken({ m, o: A.orgId, ch: "email" }, "unsubscribe", 3600); // real clock: the action verifies against now
    expect(await digestOf(confirmUnsubscribeAction(live))).toContain(`/u/${live}?done=1`);
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("opted_out");
    expect(await suppressionCount(A.orgId, sha256("post.me@example.test"))).toBe(1);
    const ctx = await loadUnsubscribeContext(db, { m, o: A.orgId, ch: "email" });
    expect(ctx).toMatchObject({ alreadyOptedOut: true, organizationName: "Oak Cliff Pilates" });
    // pressing the button twice is harmless
    expect(await digestOf(confirmUnsubscribeAction(live))).toContain("?done=1");
    expect(await suppressionCount(A.orgId, sha256("post.me@example.test"))).toBe(1);
    expect(await auditCount(A.orgId, m, "consent.unsubscribed")).toBe(1);
  });

  it("invalid, expired and cross-tenant tokens change nothing and redirect to an explanatory page", async () => {
    const m = await makeMember(db, A.orgId, { email: "keep.me@example.test" });
    await setPref(A.orgId, m, "email", "promotional", "opted_in");
    expect(await digestOf(confirmUnsubscribeAction("../../etc/passwd"))).toContain("/u/invalid");
    expect(await digestOf(confirmUnsubscribeAction("short"))).toContain("/u/invalid");
    const expired = signToken({ m, o: A.orgId, ch: "email" }, "unsubscribe", 60, new Date(Date.now() - 3600_000));
    expect(await digestOf(confirmUnsubscribeAction(expired))).toContain(`/u/${expired}`);
    expect(await digestOf(confirmUnsubscribeAction(expired))).not.toContain("done=1");
    const crossTenant = signToken({ m, o: B.orgId, ch: "email" }, "unsubscribe", 3600);
    expect(await digestOf(confirmUnsubscribeAction(crossTenant))).not.toContain("done=1");
    expect(await promotionalStatus(db, A.orgId, m, "email")).toBe("opted_in");
    expect(await suppressionCount(A.orgId, sha256("keep.me@example.test"))).toBe(0);
    expect(await loadUnsubscribeContext(db, { m, o: B.orgId, ch: "email" })).toBeNull(); // the page shows "couldn't find this subscription"
  });

  it("is rate limited per client address", async () => {
    const m = await makeMember(db, A.orgId, { email: "limited@example.test" });
    const live = signToken({ m, o: A.orgId, ch: "email" }, "unsubscribe", 3600);
    clientIp = "198.51.100.77";
    for (let i = 0; i < 20; i++) expect(await digestOf(confirmUnsubscribeAction(live))).toContain("done=1");
    expect(await digestOf(confirmUnsubscribeAction(live))).toContain("?e=rate");
    clientIp = "198.51.100.78"; // a different address is unaffected
    expect(await digestOf(confirmUnsubscribeAction(live))).toContain("done=1");
    clientIp = "203.0.113.10";
  });
});
