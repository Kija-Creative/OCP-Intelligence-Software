import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { attendMany, book, enrolled, makeClass, makeClassType, makeMember, makeOrg, makeUser, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { createCampaign } from "@/modules/campaigns/service";
import { processAttendanceEvent, redeemReward } from "@/modules/loyalty/service";
import { reconcileCampaignAttribution } from "@/modules/attribution/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { EXPORT_META, EXPORT_TYPES, exportReport, type ExportStaff, type ExportType } from "@/modules/reporting/exports";

let db: Database;
let A: TestOrg;
let B: TestOrg;
let hostileMemberId: string;
const HOSTILE = "=cmd|' /C calc'!A0";
const EMAIL = "secret.person@example.test";
const PHONE = "+12145559999";

/** Minimal RFC 4180 reader for assertions. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r" && text[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const staffOf = (org: TestOrg, role: keyof TestOrg["users"], locationIds: string[] = []): ExportStaff => ({
  userId: org.users[role], orgId: org.orgId, role: role === "frontDeskA" ? "front_desk" : role === "manager" ? "studio_manager" : role, locationIds,
});

async function seed(org: TestOrg, tag: string) {
  const type = await makeClassType(db, org.orgId, `${tag} Reformer`);
  await db.query("update class_types set name = $2 where id = $1", [type, `${tag}-CLASSTYPE`]);
  const m1 = await makeMember(db, org.orgId, { first: tag === "A" ? HOSTILE : `${tag}Only`, email: tag === "A" ? EMAIL : "b@example.test", phone: tag === "A" ? PHONE : "+12145550000" });
  const m2 = await makeMember(db, org.orgId, { first: `${tag}Second` });
  for (const m of [m1, m2]) {
    await enrolled(db, org.orgId, m);
    for (const id of await attendMany(db, { orgId: org.orgId, memberId: m, locId: org.locId, count: 5 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: org.orgId, attendanceEventId: id, now: NOW }));
  }
  await db.query("update issued_rewards set issued_at = $2 where organization_id = $1", [org.orgId, addHours(NOW, -30).toISOString()]);
  // One redemption (grip socks, no staff task) at studio A and one outstanding reward remaining.
  const code = (await db.query<{ redemption_code: string }>("select redemption_code from issued_rewards where member_id = $1 limit 1", [m1])).rows[0].redemption_code;
  const r = await redeemReward(db, { kind: "staff", userId: org.users.owner }, { organizationId: org.orgId, locationId: org.locId, code, now: addHours(NOW, -2) });
  expect(r.ok).toBe(true);
  // A campaign with a holdout, one booking, and one purchase after exposure.
  const targetClass = await makeClass(db, org.orgId, org.locId, { startsAt: addHours(NOW, 20), capacity: 20, classTypeId: type });
  const campaignId = await db.transaction((tx) => createCampaign(tx, {
    organizationId: org.orgId, name: `${tag}-CAMPAIGN`, objective: "quiet_class", targetClassId: targetClass, status: "completed", holdoutPct: 50,
  }));
  for (const [m, arm] of [[m1, "treatment"], [m2, "holdout"]] as const) {
    let nid: string | null = null;
    if (arm === "treatment") {
      nid = randomUUID();
      await db.query(
        `insert into notifications (id, organization_id, member_id, campaign_id, channel, kind, status, idempotency_key, sent_at, scheduled_for, cost_cents)
         values ($1,$2,$3,$4,'sms','promotional','sent',$5,$6,$6,3)`, [nid, org.orgId, m, campaignId, randomUUID(), addHours(NOW, -5).toISOString()]);
    }
    await db.query("insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,$4,'t')", [org.orgId, campaignId, m, arm]);
    await db.query("insert into campaign_recipients (organization_id, campaign_id, member_id, target_class_id, status, notification_id) values ($1,$2,$3,$4,$5,$6)",
      [org.orgId, campaignId, m, targetClass, arm === "treatment" ? "sent" : "holdout", nid]);
  }
  await book(db, { orgId: org.orgId, classId: targetClass, memberId: m1, locId: org.locId, bookedAt: addHours(NOW, -1) });
  await db.query("insert into purchase_records (organization_id, source, external_id, member_id, location_id, purchased_at, kind, amount_cents) values ($1,'t',$2,$3,$4,$5,'drop_in',3000)",
    [org.orgId, `p-${tag}`, m1, org.locId, addHours(NOW, -2).toISOString()]);
  await reconcileCampaignAttribution(db, { organizationId: org.orgId, now: NOW });
  await evaluateMemberRisk(db, { organizationId: org.orgId, now: NOW });
  return { m1, m2, campaignId };
}

beforeAll(async () => {
  db = await createTestDb();
  A = await makeOrg(db);
  B = await makeOrg(db);
  await db.query("update locations set name = 'B-ONLY-STUDIO' where organization_id = $1", [B.orgId]);
  await db.query("update reward_rules set name = 'B-ONLY-REWARD' where organization_id = $1", [B.orgId]);
  hostileMemberId = (await seed(A, "A")).m1;
  await seed(B, "B");
});
afterAll(async () => db.close());

const run = (staff: ExportStaff, type: string, q: Record<string, string | undefined> = { range: "28" }) => exportReport(db, staff, type, q, NOW);
const auditRows = async (orgId: string, action?: string) =>
  (await db.query<{ action: string; actor_user_id: string; entity_id: string; metadata: Record<string, unknown> }>(
    "select action, actor_user_id, entity_id, metadata from audit_logs where organization_id = $1 and ($2::text is null or action = $2) order by created_at, id", [orgId, action ?? null])).rows;

describe("export permissions", () => {
  it("front desk gets 403 for every report, receives no data, and the refusal is audited", async () => {
    const before = (await auditRows(A.orgId, "report.export_denied")).length;
    for (const type of EXPORT_TYPES) {
      const r = await run(staffOf(A, "frontDeskA", [A.locId]), type);
      expect(r).toMatchObject({ ok: false, status: 403 });
      expect(JSON.stringify(r)).not.toContain("Reformer");
    }
    const denied = await auditRows(A.orgId, "report.export_denied");
    expect(denied.length - before).toBe(EXPORT_TYPES.length);
    expect(denied.at(-1)).toMatchObject({ actor_user_id: A.users.frontDeskA, metadata: { role: "front_desk" } });
    expect((await auditRows(A.orgId, "report.exported")).filter((a) => a.actor_user_id === A.users.frontDeskA)).toHaveLength(0);
  });

  it("a studio manager (reports.view but not reports.export) is refused too", async () => {
    expect(await run(staffOf(A, "manager", [A.locId]), "class_occupancy")).toMatchObject({ ok: false, status: 403 });
  });

  it("an unknown report type from an authorised user is a 404; from front desk it is still a 403 (no probing)", async () => {
    expect(await run(staffOf(A, "owner"), "everything")).toMatchObject({ ok: false, status: 404 });
    expect(await run(staffOf(A, "frontDeskA", [A.locId]), "everything")).toMatchObject({ ok: false, status: 403 });
    expect((await auditRows(A.orgId, "report.export_denied")).some((a) => a.entity_id === "unknown")).toBe(true);
  });

  it("owner and analyst may export", async () => {
    expect((await run(staffOf(A, "owner"), "studio_performance")).ok).toBe(true);
    expect((await run(staffOf(A, "analyst"), "studio_performance")).ok).toBe(true);
  });
});

describe("parameter validation", () => {
  const owner = () => staffOf(A, "owner");
  it("rejects malformed query parameters with 400 and writes no export audit record", async () => {
    const n = (await auditRows(A.orgId, "report.exported")).length;
    for (const q of [{ range: "30" }, { studio: "nope" }, { from: "2026-03-01" }, { from: "2026-03-11", to: "2026-03-01" }, { from: "2020-01-01", to: "2026-03-01" }])
      expect(await run(owner(), "class_occupancy", q)).toMatchObject({ ok: false, status: 400 });
    expect((await auditRows(A.orgId, "report.exported")).length).toBe(n);
  });
  it("rejects a studio belonging to another organization", async () => {
    expect(await run(owner(), "class_occupancy", { studio: B.locId })).toMatchObject({ ok: false, status: 400, error: "Unknown studio." });
  });
  it("rejects a studio filter on reports that cannot be filtered by studio", async () => {
    for (const t of EXPORT_TYPES.filter((x) => !EXPORT_META[x].supportsStudio))
      expect(await run(owner(), t, { studio: A.locId })).toMatchObject({ ok: false, status: 400 });
  });
  it("a studio-restricted analyst cannot widen scope to another studio and defaults to its own", async () => {
    const restricted = await makeUser(db, A.orgId, "analyst", [A.locId]);
    const s: ExportStaff = { userId: restricted, orgId: A.orgId, role: "analyst", locationIds: [A.locId] };
    expect(await run(s, "class_occupancy", { studio: A.locId2 })).toMatchObject({ ok: false, status: 403 });
    const r = await run(s, "class_occupancy");
    expect(r.ok).toBe(true);
    if (r.ok) expect(parseCsv(r.csv).slice(1).every((row) => row[1] === "Studio a")).toBe(true);
  });
});

describe("every report", () => {
  it.each(EXPORT_TYPES)("%s: CSV headers, attachment-ready filename, audit record with row count and actor", async (type: ExportType) => {
    const before = (await auditRows(A.orgId, "report.exported")).length;
    const r = await run(staffOf(A, "owner"), type);
    if (!r.ok) throw new Error(r.error);
    const rows = parseCsv(r.csv);
    expect(rows[0].length).toBeGreaterThan(3);
    expect(rows.slice(1).every((x) => x.length === rows[0].length)).toBe(true);
    expect(rows.length - 1).toBe(r.rowCount);
    expect(r.filename).toMatch(new RegExp(`^ocp-${type.replace(/_/g, "-")}_\\d{4}-\\d{2}-\\d{2}_\\d{4}-\\d{2}-\\d{2}\\.csv$`));
    expect(r.csv.endsWith("\r\n")).toBe(true);

    const all = await auditRows(A.orgId, "report.exported");
    expect(all.length - before).toBe(1);
    expect(all.at(-1)).toMatchObject({ actor_user_id: A.users.owner, entity_id: type, metadata: { type, row_count: r.rowCount, truncated: false } });
    expect(all.at(-1)?.metadata).toHaveProperty("from");
    expect(all.at(-1)?.metadata).toHaveProperty("to");
  });

  it("an empty result is still audited with row_count 0 and still has a header", async () => {
    const r = await run(staffOf(A, "owner"), "reward_activity", { from: "2020-01-01", to: "2020-01-31" });
    if (!r.ok) throw new Error(r.error);
    expect(r.rowCount).toBe(0);
    expect(parseCsv(r.csv)).toHaveLength(1);
    expect((await auditRows(A.orgId, "report.exported")).at(-1)?.metadata).toMatchObject({ row_count: 0, range: "2020-01-01 to 2020-01-31" });
  });

  it("returns real, non-trivial rows for the seeded organization", async () => {
    const get = async (t: ExportType) => { const r = await run(staffOf(A, "owner"), t); if (!r.ok) throw new Error(r.error); return parseCsv(r.csv); };
    const perf = await get("studio_performance");
    expect(perf[1][1]).toBe("Studio a");
    expect(Number(perf[1][2])).toBeGreaterThan(0);
    const rewards = await get("reward_activity");
    expect(rewards.length).toBeGreaterThan(2);
    const h = rewards[0];
    const statusCol = h.indexOf("status");
    expect(rewards.slice(1).some((x) => x[statusCol] === "redeemed")).toBe(true);
    const costs = await get("reward_fulfillment_costs");
    const hc = costs[0];
    const socks = costs.find((x) => x[1] === "Grip socks")!;
    expect(Number(socks[hc.indexOf("redeemed_in_range")])).toBe(1);
    // fulfillment cost (650) and retail value (1800) are reported in separate columns, never merged
    expect(Number(socks[hc.indexOf("redeemed_fulfillment_cost_cents")])).toBe(650);
    expect(Number(socks[hc.indexOf("redeemed_retail_value_cents")])).toBe(1800);
    const camp = await get("campaign_results");
    expect(camp).toHaveLength(2);
    expect(camp[1][1]).toBe("A-CAMPAIGN");
    expect(camp[1][camp[0].indexOf("lift_reliability")]).toBe("insufficient_sample");
    const rev = await get("revenue_attribution");
    expect(rev.slice(1).some((x) => x[1] === "estimated" && Number(x[5]) === 3000)).toBe(true);
    const occ = await get("class_occupancy");
    expect(occ.length).toBeGreaterThan(5);
    const ret = await get("member_retention");
    expect(ret.length).toBeGreaterThan(2);
  });

  it("studio filter narrows class_occupancy to that studio", async () => {
    const r = await run(staffOf(A, "owner"), "class_occupancy", { range: "28", studio: A.locId2 });
    if (!r.ok) throw new Error(r.error);
    expect(r.rowCount).toBe(0);
  });
});

describe("personal data minimisation", () => {
  it.each(EXPORT_TYPES)("%s never contains an e-mail address, phone number or contact field", async (type: ExportType) => {
    const r = await run(staffOf(A, "owner"), type);
    if (!r.ok) throw new Error(r.error);
    const lower = r.csv.toLowerCase();
    expect(lower).not.toContain(EMAIL);
    expect(lower).not.toContain("example.test");
    expect(r.csv).not.toContain(PHONE);
    expect(r.csv).not.toContain("+1214");
    const header = parseCsv(r.csv)[0].join(",").toLowerCase();
    expect(header).not.toMatch(/email|phone|address|last_name|\bname\b/);
  });

  it("member-level reports expose member_id and first_name only", async () => {
    for (const t of ["member_retention", "reward_activity"] as const) {
      const r = await run(staffOf(A, "owner"), t);
      if (!r.ok) throw new Error(r.error);
      const h = parseCsv(r.csv)[0];
      expect(h).toContain("member_id");
      expect(h).toContain("first_name");
      expect(r.csv).not.toContain("Tester"); // fixtures' last name
    }
  });
});

describe("formula injection", () => {
  it("a hostile first name is neutralised in every member-level export", async () => {
    for (const t of ["member_retention", "reward_activity"] as const) {
      const r = await run(staffOf(A, "owner"), t);
      if (!r.ok) throw new Error(r.error);
      const rows = parseCsv(r.csv);
      const col = rows[0].indexOf("first_name");
      const names = rows.slice(1).map((x) => x[col]);
      expect(names).toContain(`'${HOSTILE}`);
      expect(names).not.toContain(HOSTILE);
      expect(rows.slice(1).every((x) => !/^[=+\-@\t\r]/.test(x[col]))).toBe(true);
    }
    expect(hostileMemberId).toBeTruthy();
  });

  it("a hostile campaign name is neutralised", async () => {
    await db.query("update campaigns set name = $2 where organization_id = $1 and name = 'A-CAMPAIGN'", [A.orgId, '=HYPERLINK("http://evil.test","x")']);
    const r = await run(staffOf(A, "owner"), "campaign_results");
    if (!r.ok) throw new Error(r.error);
    expect(parseCsv(r.csv)[1][1]).toBe('\'=HYPERLINK("http://evil.test","x")');
    await db.query("update campaigns set name = 'A-CAMPAIGN' where organization_id = $1", [A.orgId]);
  });
});

describe("tenant isolation", () => {
  it.each(EXPORT_TYPES)("%s for organization A contains nothing from organization B", async (type: ExportType) => {
    const r = await run(staffOf(A, "owner"), type);
    if (!r.ok) throw new Error(r.error);
    expect(r.csv).not.toContain("B-ONLY");
    expect(r.csv).not.toContain("B-CAMPAIGN");
    expect(r.csv).not.toContain("BOnly");
    expect(r.csv).not.toContain("BSecond");
    expect(r.csv).not.toContain(B.orgId);
    expect(r.csv).not.toContain(B.locId);
  });

  it("organization B's own export does carry its data (the isolation test is not vacuous)", async () => {
    const r = await run(staffOf(B, "owner"), "reward_fulfillment_costs");
    if (!r.ok) throw new Error(r.error);
    expect(r.csv).toContain("B-ONLY-REWARD");
    const c = await run(staffOf(B, "owner"), "campaign_results");
    if (!c.ok) throw new Error(c.error);
    expect(c.csv).toContain("B-CAMPAIGN");
    expect((await run(staffOf(B, "owner"), "class_occupancy")).ok).toBe(true);
  });

  it("an actor id from org B cannot export org A's data by passing org A's id (row-level security applies)", async () => {
    // Forged context: B's owner claims organization A. RLS hides A's rows; the audit insert is refused for a non-member.
    const forged: ExportStaff = { userId: B.users.owner, orgId: A.orgId, role: "owner", locationIds: [] };
    let leaked = "";
    try {
      const r = await run(forged, "reward_fulfillment_costs");
      if (r.ok) leaked = r.csv;
    } catch { /* RLS refused the audit write: also acceptable */ }
    expect(leaked).not.toContain("Grip socks");
    expect((await auditRows(A.orgId, "report.exported")).some((a) => a.actor_user_id === B.users.owner)).toBe(false);
  });

  it("audit records are written to the exporting organization only", async () => {
    const b = await auditRows(B.orgId, "report.exported");
    expect(b.every((x) => x.actor_user_id === B.users.owner)).toBe(true);
    const a = await auditRows(A.orgId, "report.exported");
    expect(a.every((x) => x.actor_user_id !== B.users.owner)).toBe(true);
  });
});
