import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestDb } from "../helpers/db";
import { makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { MockStudioProvider } from "@/modules/arketa/mock-provider";
import { AuthenticationError, ServerError, UnsupportedCapabilityError } from "@/modules/arketa/errors";
import { runSync, syncResource } from "@/modules/arketa/sync";
import type { ProviderCapabilities, ListOptions, Page, Resource, ResourceMap, StudioProvider } from "@/modules/arketa/types";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];
async function connection(orgId: string, provider = "mock") {
  const r = await db.query<{ id: string }>(
    `insert into integration_connections (organization_id, provider, mode, status) values ($1,$2,'mock','demo') on conflict (organization_id, provider) do update set status = 'demo' returning id`, [orgId, provider]);
  return r.rows[0].id;
}

const loc = (i: number) => ({ externalId: `L${i}`, name: `Studio ${i}` });
const cls = (i: number, over: Partial<ResourceMap["classes"]> = {}): ResourceMap["classes"] => ({
  externalId: `C${i}`, locationExternalId: "L1", classTypeName: "Reformer", instructorName: "Sam K.", startsAt: addHours(NOW, 24 + i), endsAt: addHours(NOW, 24.8 + i),
  capacity: 10, status: "scheduled", ...over,
});
const client = (i: number): ResourceMap["clients"] => ({ externalId: `M${i}`, firstName: `Member${i}`, lastName: "T", email: `m${i}@example.test` });
const resv = (i: number, classId: string, clientId: string, over: Partial<ResourceMap["reservations"]> = {}): ResourceMap["reservations"] => ({
  externalId: `R${i}`, classExternalId: classId, clientExternalId: clientId, status: "confirmed", bookedAt: addHours(NOW, -48), paymentType: "unlimited", ...over,
});

function fixtures() {
  return {
    locations: [loc(1), loc(2)],
    clients: Array.from({ length: 7 }, (_, i) => client(i + 1)),
    classes: Array.from({ length: 7 }, (_, i) => cls(i + 1)),
    reservations: Array.from({ length: 7 }, (_, i) => resv(i + 1, `C${i + 1}`, `M${i + 1}`)),
    purchases: [{ externalId: "P1", clientExternalId: "M1", purchasedAt: addHours(NOW, -5), kind: "drop_in" as const, amountCents: 3000 }],
    memberships: [{ externalId: "MS1", clientExternalId: "M1", type: "unlimited" as const, status: "active" as const, priceCents: 18900 }],
  };
}

describe("initial import", () => {
  it("imports every resource in dependency order with stable external ids", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider(fixtures(), 3);
    const { results, incomplete } = await runSync(db, { organizationId: org.orgId, connectionId: conn, provider, now: NOW, lookbackDays: 30 });
    expect(incomplete).toBe(false);
    expect(Object.fromEntries(results.map((r) => [r.resource, r.upserted]))).toMatchObject({ locations: 2, clients: 7, classes: 7, reservations: 7, purchases: 1, memberships: 1 });
    expect((await one<{ n: number }>("select count(*)::int n from classes where organization_id=$1 and source='mock'", [org.orgId])).n).toBe(7);
    expect((await one<{ name: string }>("select ct.name from classes c join class_types ct on ct.id=c.class_type_id where c.organization_id=$1 limit 1", [org.orgId])).name).toBe("Reformer");
  });

  it("paginates with cursors across several pages", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ locations: [loc(1)], clients: Array.from({ length: 11 }, (_, i) => client(i + 1)) }, 4);
    const s = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW });
    expect(s).toMatchObject({ pages: 3, fetched: 11, upserted: 11, complete: true });
  });

  it("re-running and overlapping runs never duplicate records", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider(fixtures(), 3);
    await runSync(db, { organizationId: org.orgId, connectionId: conn, provider, now: NOW });
    await Promise.all([1, 2].map(() => runSync(db, { organizationId: org.orgId, connectionId: conn, provider, now: NOW })));
    for (const t of ["members", "classes", "reservations", "locations", "purchase_records", "membership_snapshots"])
      // makeOrg() itself creates two source='test' locations; count only what the sync produced (source 'mock')
      expect((await one<{ n: number }>(`select count(*)::int n from ${t} where organization_id=$1 and source = 'mock'`, [org.orgId])).n).toBe(t === "members" || t === "classes" || t === "reservations" ? 7 : t === "locations" ? 2 : 1);
  });

  it("persists a checkpoint and last sync time", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider: new MockStudioProvider({ locations: [loc(1)] }), resource: "locations", now: NOW });
    const ck = await one<{ cursor: string | null; last_synced_at: Date }>("select cursor, last_synced_at from sync_checkpoints where organization_id=$1 and resource='locations'", [org.orgId]);
    expect(ck.cursor).toBeNull();
    expect(ck.last_synced_at.toISOString()).toBe(NOW.toISOString());
    const job = await one<{ status: string; correlation_id: string; stats: { upserted: number } }>("select status, correlation_id, stats from sync_jobs where organization_id=$1", [org.orgId]);
    expect(job).toMatchObject({ status: "succeeded", stats: { upserted: 1 } });
    expect(job.correlation_id).toBeTruthy();
  });
});

describe("interruption and recovery", () => {
  it("an interrupted sync resumes from the last committed page without refetching or duplicating", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ locations: [loc(1)], clients: Array.from({ length: 10 }, (_, i) => client(i + 1)) }, 3);
    provider.failOnCall = { n: 3, error: new ServerError(503) }; // page 3 of 4 blows up
    await expect(syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW })).rejects.toBeInstanceOf(ServerError);
    expect((await one<{ n: number }>("select count(*)::int n from members where organization_id=$1", [org.orgId])).n).toBe(6); // two pages were committed
    expect((await one<{ cursor: string }>("select cursor from sync_checkpoints where organization_id=$1 and resource='clients'", [org.orgId])).cursor).toBe("6");
    expect((await one<{ status: string; error: string }>("select status, error from sync_jobs where organization_id=$1 and status='failed'", [org.orgId])).error).toMatch(/temporary error/);

    provider.calls = 0;
    const resumed = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW });
    expect(resumed).toMatchObject({ complete: true, pages: 2, fetched: 4 }); // only the remaining pages
    expect(provider.calls).toBe(2);
    expect((await one<{ n: number }>("select count(*)::int n from members where organization_id=$1", [org.orgId])).n).toBe(10);
  });

  it("a page budget returns incomplete + cursor (never silently discards work) and the next run continues", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ locations: [loc(1)], clients: Array.from({ length: 10 }, (_, i) => client(i + 1)) }, 3);
    const first = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW, maxPages: 2 });
    expect(first).toMatchObject({ complete: false, cursor: "6", upserted: 6 });
    const second = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW, maxPages: 2 });
    expect(second).toMatchObject({ complete: true, upserted: 4 });
  });

  it("`fresh` ignores the saved cursor", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ clients: Array.from({ length: 5 }, (_, i) => client(i + 1)) }, 2);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW, maxPages: 1 });
    expect((await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW, fresh: true })).fetched).toBe(5);
  });

  it("authentication failures are recorded, mark the connection unhealthy and are not retryable", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ clients: [client(1)] });
    provider.failOnCall = { n: 1, error: new AuthenticationError(401) };
    await expect(syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW })).rejects.toBeInstanceOf(AuthenticationError);
    expect(await one("select status, health from integration_connections where id=$1", [conn])).toMatchObject({ status: "error", health: { ok: false } });
  });

  it("temporary errors do not mark the connection as errored", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ clients: [client(1)] });
    provider.failOnCall = { n: 1, error: new ServerError(502) };
    await expect(syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW })).rejects.toBeInstanceOf(ServerError);
    expect((await one<{ status: string }>("select status from integration_connections where id=$1", [conn])).status).toBe("demo");
  });
});

describe("data changes at the source", () => {
  async function seeded() {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const data = fixtures();
    const provider = new MockStudioProvider(data);
    await runSync(db, { organizationId: org.orgId, connectionId: conn, provider, now: NOW });
    return { org, conn, data, provider };
  }

  it("updated attendance is reflected in place (no-show becomes checked in, verified flag follows the source)", async () => {
    const { org, conn, data, provider } = await seeded();
    data.reservations[0] = resv(1, "C1", "M1", { attendance: { status: "no_show", at: addHours(NOW, 25), verified: true } });
    provider.setData(data);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW, fresh: true });
    expect(await one("select status, verified from attendance_events where organization_id=$1", [org.orgId])).toMatchObject({ status: "no_show", verified: true });
    data.reservations[0] = resv(1, "C1", "M1", { attendance: { status: "checked_in", at: addHours(NOW, 25), verified: true } });
    provider.setData(data);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW, fresh: true });
    expect(await one("select status, verified from attendance_events where organization_id=$1", [org.orgId])).toMatchObject({ status: "checked_in", verified: true });
    expect((await one<{ n: number }>("select count(*)::int n from attendance_events where organization_id=$1", [org.orgId])).n).toBe(1);
  });

  it("canceled classes and canceled reservations update existing rows", async () => {
    const { org, conn, data, provider } = await seeded();
    data.classes[1] = cls(2, { status: "canceled" });
    data.reservations[1] = resv(2, "C2", "M2", { status: "canceled", canceledAt: addHours(NOW, -1) });
    provider.setData(data);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "classes", now: NOW, fresh: true });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW, fresh: true });
    expect((await one<{ status: string }>("select status from classes where organization_id=$1 and external_id='C2'", [org.orgId])).status).toBe("canceled");
    expect((await one<{ status: string }>("select status from reservations where organization_id=$1 and external_id='R2'", [org.orgId])).status).toBe("canceled");
  });

  it("a re-booking with a new reservation id replaces the old row for the same class and member", async () => {
    const { org, conn, data, provider } = await seeded();
    data.reservations[2] = resv(99, "C3", "M3", { status: "confirmed" }); // same class+member, new id
    provider.setData(data);
    const s = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW, fresh: true });
    expect(s.rejected).toBe(0);
    const rows = (await db.query<{ external_id: string }>("select r.external_id from reservations r join classes c on c.id=r.class_id where c.organization_id=$1 and c.external_id='C3'", [org.orgId])).rows;
    expect(rows.map((r) => r.external_id)).toEqual(["R99"]);
  });

  it("members keep our consent, exclusion and demo fields when the source updates them", async () => {
    const { org, conn, data, provider } = await seeded();
    await db.query("update members set excluded = true, exclusion_reason = 'staff request' where organization_id=$1 and external_id='M1'", [org.orgId]);
    data.clients[0] = { ...data.clients[0], firstName: "Renamed", email: "new@example.test" };
    provider.setData(data);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW, fresh: true });
    expect(await one("select first_name, email, excluded, exclusion_reason from members where organization_id=$1 and external_id='M1'", [org.orgId]))
      .toMatchObject({ first_name: "Renamed", email: "new@example.test", excluded: true, exclusion_reason: "staff request" });
  });

  it("missing optional fields are fine; a booking URL that is not https is discarded, never stored", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ locations: [loc(1)], classes: [cls(1, { instructorName: undefined, classTypeName: undefined, bookingUrl: "javascript:alert(1)" }), cls(2, { bookingUrl: "https://www.oakcliffpilates.com/x" })] });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "locations", now: NOW });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "classes", now: NOW });
    const rows = (await db.query<{ external_id: string; booking_url: string | null; class_type_id: string | null }>("select external_id, booking_url, class_type_id from classes where organization_id=$1 order by external_id", [org.orgId])).rows;
    expect(rows[0]).toMatchObject({ booking_url: null, class_type_id: null });
    expect(rows[1].booking_url).toBe("https://www.oakcliffpilates.com/x");
  });
});

describe("unresolved references and capabilities", () => {
  it("a reservation for a class that is not synced yet is recorded as a failed event, then resolved once the class arrives", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const data = { locations: [loc(1)], clients: [client(1)], classes: [] as ResourceMap["classes"][], reservations: [resv(1, "C1", "M1")] };
    const provider = new MockStudioProvider(data);
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "locations", now: NOW });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "clients", now: NOW });
    const s1 = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW });
    expect(s1).toMatchObject({ upserted: 0, rejected: 1 });
    expect(await one("select error, status, payload from failed_events where organization_id=$1", [org.orgId])).toMatchObject({ error: "class_not_synced", status: "pending", payload: { external_id: "R1" } });

    provider.setData({ ...data, classes: [cls(1)] });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "classes", now: NOW });
    await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "reservations", now: NOW, fresh: true });
    expect((await one<{ status: string }>("select status from failed_events where organization_id=$1", [org.orgId])).status).toBe("resolved");
    expect((await one<{ n: number }>("select count(*)::int n from reservations where organization_id=$1", [org.orgId])).n).toBe(1);
  });

  it("unsupported capabilities are skipped with the reason, not treated as success or failure", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    const provider = new MockStudioProvider({ locations: [loc(1)] });
    const s = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider, resource: "purchases", now: NOW });
    expect(s).toMatchObject({ complete: true, upserted: 0 });
    expect(s.skipped).toMatch(/No fixtures/);
    await expect(provider.list("purchases", {})).rejects.toBeInstanceOf(UnsupportedCapabilityError);
  });

  it("per-class resources iterate the classes in the window and checkpoint each class separately", async () => {
    const org = await makeOrg(db);
    const conn = await connection(org.orgId);
    class PerClass implements StudioProvider {
      readonly source = "mock" as const; readonly name = "perclass"; readonly mode = "mock" as const; requested: (string | undefined)[] = [];
      capabilities(): ProviderCapabilities {
        const ok = { support: "verified" as const, note: "t" };
        return { resources: { locations: ok, rooms: ok, classes: ok, clients: ok, purchases: ok, memberships: ok, reservations: { ...ok, scope: "per_class" } }, attendance: ok, referrals: ok };
      }
      async list<R extends Resource>(resource: R, o: ListOptions): Promise<Page<ResourceMap[R]>> {
        this.requested.push(o.classExternalId);
        const map: Record<string, unknown[]> = {
          locations: [loc(1)], clients: [client(1), client(2)], classes: [cls(1), cls(2)],
          reservations: o.classExternalId === "C1" ? [resv(1, "C1", "M1")] : [resv(2, "C2", "M2")],
        };
        return { items: (map[resource] ?? []) as ResourceMap[R][], nextCursor: null };
      }
    }
    const p = new PerClass();
    for (const r of ["locations", "clients", "classes"] as const) await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider: p, resource: r, now: NOW });
    const s = await syncResource(db, { organizationId: org.orgId, connectionId: conn, provider: p, resource: "reservations", now: NOW, from: addHours(NOW, 0), to: addHours(NOW, 100) });
    expect(s).toMatchObject({ complete: true, upserted: 2, pages: 2 });
    expect(p.requested.filter(Boolean).sort()).toEqual(["C1", "C2"]);
    expect((await one<{ n: number }>("select count(*)::int n from sync_checkpoints where organization_id=$1 and resource like 'reservations:%'", [org.orgId])).n).toBe(2);
  });
});

describe("tenant isolation", () => {
  it("two organizations may share external ids without interfering", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    for (const org of [a, b]) {
      const conn = await connection(org.orgId);
      await runSync(db, { organizationId: org.orgId, connectionId: conn, provider: new MockStudioProvider(fixtures()), now: NOW });
    }
    for (const org of [a, b]) expect((await one<{ n: number }>("select count(*)::int n from members where organization_id=$1", [org.orgId])).n).toBe(7);
    expect(randomUUID()).toBeTruthy();
  });
});
