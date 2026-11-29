import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import { attendMany, enrolled, makeMember, makeOrg, NOW } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import {
  backoffSeconds, claimJob, completeJob, enqueueJob, failJob, listJobs, retryJob, runDueJobs, scheduleRecurringJobs, DEFAULT_SCHEDULE,
  type JobHandler, type JobType,
} from "@/lib/jobs/queue";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0];

describe("queue semantics", () => {
  it("enqueueing the same idempotency key twice creates one job", async () => {
    const org = await makeOrg(db);
    const a = await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: "k1", runAt: NOW });
    const b = await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: "k1", runAt: NOW });
    expect(a.enqueued).toBe(true);
    expect(b).toEqual({ enqueued: false, id: null });
  });

  it("concurrent workers each claim a different job; none is claimed twice", async () => {
    const org = await makeOrg(db);
    for (let i = 0; i < 4; i++) await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: `c-${org.orgId}-${i}`, runAt: NOW });
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => claimJob(db, { workerId: `w${i}`, now: NOW, jobTypes: ["expire_rewards"] })));
    const ids = claims.filter(Boolean).map((j) => j!.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(4);
    const mine = ids.filter(async () => true);
    expect(mine.length).toBe(new Set(mine).size);
  });

  it("future jobs are not claimed until due", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "generate_daily_metrics", idempotencyKey: `future-${org.orgId}`, runAt: addHours(NOW, 2) });
    expect(await claimJob(db, { workerId: "w", now: NOW, jobTypes: ["generate_daily_metrics"] })).toBeNull();
    expect(await claimJob(db, { workerId: "w", now: addHours(NOW, 3), jobTypes: ["generate_daily_metrics"] })).not.toBeNull();
  });

  it("a job whose worker crashed becomes claimable again after the lease expires: nothing is dropped", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "update_wallet_passes", idempotencyKey: `lease-${org.orgId}`, runAt: NOW });
    const first = await claimJob(db, { workerId: "crashy", now: NOW, leaseSeconds: 60, jobTypes: ["update_wallet_passes"] });
    expect(first?.attempts).toBe(1);
    expect(await claimJob(db, { workerId: "other", now: addHours(NOW, 0.01), jobTypes: ["update_wallet_passes"] })).toBeNull(); // lease still held
    const second = await claimJob(db, { workerId: "rescuer", now: addHours(NOW, 0.1), jobTypes: ["update_wallet_passes"] });
    expect(second).toMatchObject({ id: first!.id, attempts: 2 });
  });

  it("failures back off with jitter and become dead letters after max attempts", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "sync_members", idempotencyKey: `dead-${org.orgId}`, runAt: NOW, maxAttempts: 2 });
    const j1 = (await claimJob(db, { workerId: "w", now: NOW, jobTypes: ["sync_members"] }))!;
    expect(await failJob(db, j1, new Error("boom 1"), NOW, () => 0)).toBe("retry");
    const row = await one<{ status: string; run_at: Date; last_error: string }>("select status, run_at, last_error from scheduled_jobs where id=$1", [j1.id]);
    expect(row.status).toBe("queued");
    expect(row.run_at.getTime()).toBeGreaterThan(NOW.getTime());
    expect(row.last_error).toBe("boom 1");

    const j2 = (await claimJob(db, { workerId: "w", now: addHours(NOW, 1), jobTypes: ["sync_members"] }))!;
    expect(j2.attempts).toBe(2);
    expect(await failJob(db, j2, new Error("boom 2"), addHours(NOW, 1))).toBe("dead");
    expect((await one<{ status: string }>("select status from scheduled_jobs where id=$1", [j1.id])).status).toBe("dead");
    expect((await one<{ n: number }>("select count(*)::int n from failed_events where organization_id=$1 and status='dead'", [org.orgId])).n).toBe(1);
    expect(await claimJob(db, { workerId: "w", now: addHours(NOW, 9), jobTypes: ["sync_members"] })).toBeNull(); // dead jobs do not run

    expect(await retryJob(db, org.orgId, j1.id, addHours(NOW, 9))).toBe(true); // manual retry
    expect(await claimJob(db, { workerId: "w", now: addHours(NOW, 9), jobTypes: ["sync_members"] })).toMatchObject({ id: j1.id, attempts: 1 });
  });

  it("manual retry is tenant scoped and only applies to dead/failed jobs", async () => {
    const a = await makeOrg(db);
    const b = await makeOrg(db);
    const { id } = await enqueueJob(db, { organizationId: a.orgId, jobType: "sync_members", idempotencyKey: `x-${a.orgId}`, maxAttempts: 1 });
    expect(await retryJob(db, a.orgId, id!)).toBe(false); // queued, not dead
    const j = (await claimJob(db, { workerId: "w", jobTypes: ["sync_members"], organizationId: a.orgId }))!;
    expect(j.id).toBe(id);
    await failJob(db, j, new Error("x"));
    expect(await retryJob(db, b.orgId, id!)).toBe(false); // other tenant
    expect(await retryJob(db, a.orgId, id!)).toBe(true);
  });

  it("backoff grows exponentially, is capped and jittered", () => {
    expect(backoffSeconds(1, () => 1)).toBe(30);
    expect(backoffSeconds(3, () => 1)).toBe(120);
    expect(backoffSeconds(3, () => 0)).toBe(60);
    expect(backoffSeconds(20, () => 1)).toBe(3600);
  });
});

describe("runner", () => {
  it("runs handlers, records duration, correlation id and results", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: `run-${org.orgId}`, runAt: NOW });
    let seen: string | null = null;
    const handlers: Partial<Record<JobType, JobHandler>> = { expire_rewards: async ({ correlationId }) => { seen = correlationId; return { expired: 0 }; } };
    const summary = await runDueJobs(db, handlers, { now: () => NOW, jobTypes: ["expire_rewards"], maxJobs: 50 });
    expect(summary.succeeded).toBeGreaterThanOrEqual(1);
    const job = (await listJobs(db, org.orgId))[0];
    expect(job).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(job.duration_ms).not.toBeNull();
    expect(job.correlation_id).toBe(seen);
  });

  it("a missing handler fails the job visibly rather than dropping it", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "evaluate_referrals", idempotencyKey: `nh-${org.orgId}`, runAt: NOW, maxAttempts: 1 });
    const s = await runDueJobs(db, {}, { now: () => NOW, jobTypes: ["evaluate_referrals"] });
    expect(s.dead).toBe(1);
    expect((await listJobs(db, org.orgId, { status: "dead" }))[0].last_error).toMatch(/No handler/);
  });

  it("unimplemented capabilities report 'skipped', never a silent success", async () => {
    const org = await makeOrg(db);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "sync_attendance", idempotencyKey: `sk-${org.orgId}`, runAt: NOW });
    await runDueJobs(db, JOB_HANDLERS, { now: () => NOW, jobTypes: ["sync_attendance"] });
    const job = (await listJobs(db, org.orgId))[0];
    expect(job.result).toMatchObject({ skipped: true });
  });

  it("recurring scheduling creates each logical run once per time bucket", async () => {
    const org = await makeOrg(db);
    const first = await scheduleRecurringJobs(db, org.orgId, NOW);
    expect(first).toBe(Object.keys(DEFAULT_SCHEDULE).length);
    expect(await scheduleRecurringJobs(db, org.orgId, addHours(NOW, 0.05))).toBe(0); // same buckets
    expect(await scheduleRecurringJobs(db, org.orgId, addHours(NOW, 0.3))).toBeGreaterThan(0); // 15-min / 5-min buckets rolled over
  });
});

describe("handlers are safe under concurrency", () => {
  it("two concurrent reconcile_loyalty runs never duplicate stamps or rewards", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, m);
    await attendMany(db, { orgId: org.orgId, memberId: m, locId: org.locId, count: 6 });
    await enqueueJob(db, { organizationId: org.orgId, jobType: "reconcile_loyalty", idempotencyKey: `rl-a-${org.orgId}`, runAt: NOW });
    await enqueueJob(db, { organizationId: org.orgId, jobType: "reconcile_loyalty", idempotencyKey: `rl-b-${org.orgId}`, runAt: NOW });
    const [s1, s2] = await Promise.all([
      runDueJobs(db, JOB_HANDLERS, { now: () => NOW, workerId: "A", jobTypes: ["reconcile_loyalty"], maxJobs: 1 }),
      runDueJobs(db, JOB_HANDLERS, { now: () => NOW, workerId: "B", jobTypes: ["reconcile_loyalty"], maxJobs: 1 }),
    ]);
    expect(s1.dead + s2.dead).toBe(0);
    expect((await one<{ n: number }>("select count(*)::int n from loyalty_ledger where member_id=$1", [m])).n).toBe(6);
    expect((await one<{ n: number }>("select lifetime_stamps n from loyalty_accounts where member_id=$1", [m])).n).toBe(6);
    expect((await one<{ n: number }>("select count(*)::int n from issued_rewards where member_id=$1", [m])).n).toBe(1);
  });

  it("expire_rewards expires only overdue available rewards", async () => {
    const org = await makeOrg(db);
    const m = await makeMember(db, org.orgId);
    const { account } = await enrolled(db, org.orgId, m);
    for (const [code, exp] of [["AAAAAA11", -1], ["BBBBBB22", 5], ["CCCCCC33", null]] as const)
      await db.query(
        `insert into issued_rewards (organization_id, account_id, member_id, reward_rule_id, cycle_number, expires_at, redemption_code)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [org.orgId, account.id, m, org.socksRuleId, code === "AAAAAA11" ? 1 : code === "BBBBBB22" ? 2 : 3, exp === null ? null : addHours(NOW, exp * 24).toISOString(), code]);
    await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: `er-${org.orgId}`, runAt: NOW });
    await runDueJobs(db, JOB_HANDLERS, { now: () => NOW, jobTypes: ["expire_rewards"] });
    const rows = (await db.query<{ redemption_code: string; status: string }>("select redemption_code, status from issued_rewards where member_id=$1 order by redemption_code", [m])).rows;
    expect(rows).toEqual([{ redemption_code: "AAAAAA11", status: "expired" }, { redemption_code: "BBBBBB22", status: "available" }, { redemption_code: "CCCCCC33", status: "available" }]);
  });
});

it("completeJob only completes a running job", async () => {
  const org = await makeOrg(db);
  const { id } = await enqueueJob(db, { organizationId: org.orgId, jobType: "expire_rewards", idempotencyKey: `cj-${org.orgId}`, runAt: NOW });
  await completeJob(db, { id: id! } as never, {}, NOW);
  expect((await one<{ status: string }>("select status from scheduled_jobs where id=$1", [id])).status).toBe("queued");
});

describe("manual run-now vs periodic scheduling", () => {
  it("a forced (manual) schedule always creates fresh jobs, while the periodic one stays once-per-bucket", async () => {
    const org = await makeOrg(db);
    const first = await scheduleRecurringJobs(db, org.orgId, NOW);
    expect(await scheduleRecurringJobs(db, org.orgId, NOW)).toBe(0); // same bucket: nothing new
    const forced = await scheduleRecurringJobs(db, org.orgId, NOW, undefined, { force: true });
    expect(forced).toBe(first); // run-now creates every job again
    expect(await scheduleRecurringJobs(db, org.orgId, NOW, undefined, { force: true })).toBe(first); // and again
    expect(await scheduleRecurringJobs(db, org.orgId, NOW)).toBe(0); // the periodic key is untouched
  });
});
