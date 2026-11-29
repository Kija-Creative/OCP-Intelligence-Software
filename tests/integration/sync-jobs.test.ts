import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { enqueueJob, listJobs, runDueJobs } from "@/lib/jobs/queue";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { resolveStudioSource, setStudioSourceOverride } from "@/modules/arketa/factory";
import { MockStudioProvider } from "@/modules/arketa/mock-provider";
import { AuthenticationError } from "@/modules/arketa/errors";
import { encryptJson } from "@/lib/security/crypto";
import { resetEnvCache } from "@/config/env";
import type { ResourceMap } from "@/modules/arketa/types";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());
afterEach(() => {
  setStudioSourceOverride(null);
  delete process.env.LIVE_ARKETA_ENABLED;
  resetEnvCache();
});

async function conn(orgId: string, mode: "mock" | "live", config?: unknown) {
  const r = await db.query<{ id: string }>(
    `insert into integration_connections (organization_id, provider, mode, status, config_encrypted) values ($1,'arketa',$2,'connected',$3)
     on conflict (organization_id, provider) do update set mode = excluded.mode, config_encrypted = excluded.config_encrypted returning id`,
    [orgId, mode, config ? encryptJson(config) : null]);
  return r.rows[0].id;
}
const run = async (orgId: string, type: "sync_members" | "sync_upcoming_classes", key: string, payload = {}) => {
  await enqueueJob(db, { organizationId: orgId, jobType: type, idempotencyKey: key, payload, runAt: NOW, maxAttempts: 3 });
  return runDueJobs(db, JOB_HANDLERS, { now: () => NOW, organizationId: orgId, maxJobs: 5 });
};
const client = (i: number): ResourceMap["clients"] => ({ externalId: `M${i}`, firstName: `M${i}` });

describe("studio source resolution never goes live by accident", () => {
  it("a mock connection is skipped with an explicit demonstration-mode reason", async () => {
    const org = await makeOrg(db);
    await conn(org.orgId, "mock");
    const s = await resolveStudioSource(db, org.orgId);
    expect(s).toMatchObject({ ok: false });
    expect(!s.ok && s.reason).toMatch(/Demonstration mode/);
  });

  it("a live connection still needs the LIVE_ARKETA_ENABLED switch", async () => {
    const org = await makeOrg(db);
    await conn(org.orgId, "live", { partnerId: "p1", apiKey: "k" });
    const off = await resolveStudioSource(db, org.orgId);
    expect(!off.ok && off.reason).toMatch(/LIVE_ARKETA_ENABLED/);
    process.env.LIVE_ARKETA_ENABLED = "true";
    resetEnvCache();
    const on = await resolveStudioSource(db, org.orgId);
    expect(on.ok && on.provider.mode).toBe("live");
  });

  it("missing, undecryptable or absent configuration is reported, not guessed", async () => {
    process.env.LIVE_ARKETA_ENABLED = "true";
    resetEnvCache();
    const none = await makeOrg(db);
    expect((await resolveStudioSource(db, none.orgId))).toMatchObject({ ok: false });
    const noCreds = await makeOrg(db);
    await conn(noCreds.orgId, "live");
    expect((await resolveStudioSource(db, noCreds.orgId) as { reason: string }).reason).toMatch(/credentials/i);
    const bad = await makeOrg(db);
    await db.query("insert into integration_connections (organization_id, provider, mode, status, config_encrypted) values ($1,'arketa','live','connected','v1.garbage.garbage.garbage')", [bad.orgId]);
    expect((await resolveStudioSource(db, bad.orgId) as { reason: string }).reason).toMatch(/could not be read/);
  });

  it("the stored configuration is encrypted at rest", async () => {
    const org = await makeOrg(db);
    await conn(org.orgId, "live", { partnerId: "p1", apiKey: "SUPER-SECRET-KEY" });
    const raw = (await db.query<{ config_encrypted: string }>("select config_encrypted from integration_connections where organization_id=$1", [org.orgId])).rows[0].config_encrypted;
    expect(raw).toMatch(/^v1\./);
    expect(raw).not.toContain("SUPER-SECRET-KEY");
  });
});

describe("sync job handlers", () => {
  it("skip in demonstration mode and show SKIPPED with the reason", async () => {
    const org = await makeOrg(db);
    await conn(org.orgId, "mock");
    await run(org.orgId, "sync_members", `sk-${org.orgId}`);
    const job = (await listJobs(db, org.orgId))[0];
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ skipped: true, reason: expect.stringMatching(/Demonstration mode/) });
  });

  it("run the sync when a provider is available", async () => {
    const org = await makeOrg(db);
    const id = await conn(org.orgId, "mock");
    const provider = new MockStudioProvider({ clients: [client(1), client(2)], memberships: [] });
    setStudioSourceOverride(async () => ({ ok: true, connectionId: id, provider }));
    await run(org.orgId, "sync_members", `ok-${org.orgId}`);
    const job = (await listJobs(db, org.orgId))[0];
    expect(job.result).toMatchObject({ complete: true });
    expect((await db.query<{ n: number }>("select count(*)::int n from members where organization_id=$1 and source='mock'", [org.orgId])).rows[0].n).toBe(2);
  });

  it("an unfinished sync is continued by a follow-up job (never dropped) until it completes", async () => {
    const org = await makeOrg(db);
    const id = await conn(org.orgId, "mock");
    const provider = new MockStudioProvider({ clients: Array.from({ length: 45 }, (_, i) => client(i + 1)), memberships: [] }, 1); // 45 pages > the 40-page budget
    setStudioSourceOverride(async () => ({ ok: true, connectionId: id, provider }));
    await enqueueJob(db, { organizationId: org.orgId, jobType: "sync_members", idempotencyKey: `cont-${org.orgId}`, runAt: NOW });
    const summary = await runDueJobs(db, JOB_HANDLERS, { now: () => NOW, organizationId: org.orgId, maxJobs: 5 });
    expect(summary.succeeded).toBe(2); // original + its continuation, in the same drain
    const jobs = await listJobs(db, org.orgId);
    expect(jobs.map((j) => j.idempotency_key).sort()).toEqual([`cont-${org.orgId}`, `cont-${org.orgId}:c1`]);
    expect(jobs.find((j) => j.idempotency_key.endsWith(":c1"))!.result).toMatchObject({ complete: true });
    expect((await db.query<{ n: number }>("select count(*)::int n from members where organization_id=$1 and source='mock'", [org.orgId])).rows[0].n).toBe(45);
  });

  it("rejected credentials go straight to dead-letter after ONE attempt (no retry storm)", async () => {
    const org = await makeOrg(db);
    const id = await conn(org.orgId, "mock");
    const provider = new MockStudioProvider({ clients: [client(1)], memberships: [] });
    provider.failOnCall = { n: 1, error: new AuthenticationError(401) };
    setStudioSourceOverride(async () => ({ ok: true, connectionId: id, provider }));
    const s = await run(org.orgId, "sync_members", `auth-${org.orgId}`);
    expect(s.dead).toBe(1);
    const job = (await listJobs(db, org.orgId, { status: "dead" }))[0];
    expect(job.attempts).toBe(1);
    expect(job.last_error).toMatch(/credentials/i);
    expect((await db.query<{ n: number }>("select count(*)::int n from failed_events where organization_id=$1 and status='dead'", [org.orgId])).rows[0].n).toBe(1);
  });

  it("temporary provider failures are retried with backoff, not dead-lettered immediately", async () => {
    const org = await makeOrg(db);
    const id = await conn(org.orgId, "mock");
    const provider = new MockStudioProvider({ clients: [client(1)], memberships: [] });
    const { ServerError } = await import("@/modules/arketa/errors");
    provider.failOnCall = { n: 1, error: new ServerError(503) };
    setStudioSourceOverride(async () => ({ ok: true, connectionId: id, provider }));
    const s = await run(org.orgId, "sync_members", `tmp-${org.orgId}`);
    expect(s).toMatchObject({ retried: 1, dead: 0 });
    expect((await listJobs(db, org.orgId))[0].status).toBe("queued");
  });
});
