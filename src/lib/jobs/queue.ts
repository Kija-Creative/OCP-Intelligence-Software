import { randomUUID } from "node:crypto";
import type { Database } from "@/lib/database/types";
import { logger } from "@/lib/logging/logger";

/**
 * Durable, idempotent job queue backed by the scheduled_jobs table.
 *
 *  - idempotency_key is UNIQUE: enqueueing the same logical job twice is a no-op
 *  - claiming uses a lease (locked_until). A worker that crashes mid-job simply lets the
 *    lease expire and the job becomes claimable again: nothing is silently dropped
 *  - FOR UPDATE SKIP LOCKED: concurrent workers never claim the same job
 *  - failures back off exponentially with jitter; after max_attempts the job is `dead`
 *    (dead-letter) and recorded in failed_events for operator review / manual retry
 *  - handlers MUST be idempotent: a job can run more than once after a lease expiry
 */

export type JobType =
  | "sync_upcoming_classes" | "sync_recent_reservations" | "sync_attendance" | "sync_members" | "sync_purchases"
  | "reconcile_loyalty" | "evaluate_member_risk" | "evaluate_quiet_classes" | "evaluate_win_back" | "evaluate_freed_spots" | "evaluate_intro_offers" | "evaluate_referrals"
  | "process_campaign_queue" | "update_wallet_passes" | "reconcile_campaign_attribution" | "expire_rewards" | "generate_daily_metrics";

/** Throw from a handler when retrying cannot help (e.g. rejected credentials): the job goes straight to dead-letter. */
export class NonRetryableError extends Error {}

export interface JobRow {
  id: string;
  organization_id: string | null;
  job_type: JobType;
  idempotency_key: string;
  status: "queued" | "running" | "succeeded" | "failed" | "dead";
  payload: Record<string, unknown>;
  run_at: Date;
  attempts: number;
  max_attempts: number;
  correlation_id: string | null;
  last_error: string | null;
}

export async function enqueueJob(
  db: Database,
  input: { organizationId: string | null; jobType: JobType; idempotencyKey: string; payload?: Record<string, unknown>; runAt?: Date; maxAttempts?: number },
): Promise<{ enqueued: boolean; id: string | null }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into scheduled_jobs (organization_id, job_type, idempotency_key, payload, run_at, max_attempts, correlation_id)
     values ($1,$2,$3,$4::jsonb,$5,$6,$7) on conflict (idempotency_key) do nothing returning id`,
    [input.organizationId, input.jobType, input.idempotencyKey, JSON.stringify(input.payload ?? {}), (input.runAt ?? new Date()).toISOString(),
      input.maxAttempts ?? 5, randomUUID()]);
  return { enqueued: rows.length > 0, id: rows[0]?.id ?? null };
}

/** Claims at most one runnable job (queued and due, or running with an expired lease). */
export async function claimJob(
  db: Database, input: { workerId: string; now?: Date; leaseSeconds?: number; jobTypes?: JobType[]; organizationId?: string },
): Promise<JobRow | null> {
  const now = input.now ?? new Date();
  const lease = new Date(now.getTime() + (input.leaseSeconds ?? 300) * 1000);
  const { rows } = await db.query<JobRow>(
    `update scheduled_jobs set status = 'running', locked_by = $1, locked_until = $2, attempts = attempts + 1,
            started_at = $3, finished_at = null
      where id = (
        select id from scheduled_jobs
         where ((status = 'queued' and run_at <= $3) or (status = 'running' and locked_until < $3))
           and ($4::text[] is null or job_type = any($4::text[]))
           and ($5::uuid is null or organization_id = $5::uuid)
         order by run_at, created_at limit 1 for update skip locked)
      returning id, organization_id, job_type, idempotency_key, status, payload, run_at, attempts, max_attempts, correlation_id, last_error`,
    [input.workerId, lease.toISOString(), now.toISOString(), input.jobTypes ?? null, input.organizationId ?? null]);
  return rows[0] ?? null;
}

export const backoffSeconds = (attempt: number, rand = Math.random) =>
  Math.round(Math.min(3600, 30 * 2 ** (attempt - 1)) * (0.5 + rand() * 0.5)); // 50-100% jitter

export async function completeJob(db: Database, job: JobRow, result: unknown, now = new Date()): Promise<void> {
  await db.query(
    `update scheduled_jobs set status = 'succeeded', finished_at = $2, locked_by = null, locked_until = null,
            duration_ms = greatest(0, floor(extract(epoch from ($2::timestamptz - started_at)) * 1000))::int, result = $3::jsonb, last_error = null
      where id = $1 and status = 'running'`, [job.id, now.toISOString(), JSON.stringify(result ?? {})]);
}

export async function failJob(db: Database, job: JobRow, error: unknown, now = new Date(), rand = Math.random): Promise<"retry" | "dead"> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  if (error instanceof NonRetryableError || job.attempts >= job.max_attempts) {
    await db.transaction(async (tx) => {
      await tx.query(
        `update scheduled_jobs set status = 'dead', finished_at = $2, locked_by = null, locked_until = null, last_error = $3,
                duration_ms = greatest(0, floor(extract(epoch from ($2::timestamptz - started_at)) * 1000))::int where id = $1`,
        [job.id, now.toISOString(), message]);
      if (job.organization_id)
        await tx.query(
          `insert into failed_events (organization_id, source, event_type, payload, error, attempts, status)
           values ($1,'scheduler',$2,$3::jsonb,$4,$5,'dead')`,
          [job.organization_id, job.job_type, JSON.stringify({ job_id: job.id, correlation_id: job.correlation_id }), message, job.attempts]);
    });
    logger.error("job moved to dead letter", { job: job.id, type: job.job_type, attempts: job.attempts, error: message });
    return "dead";
  }
  await db.query(
    `update scheduled_jobs set status = 'queued', run_at = $2, locked_by = null, locked_until = null, last_error = $3,
            duration_ms = greatest(0, floor(extract(epoch from ($4::timestamptz - started_at)) * 1000))::int where id = $1`,
    [job.id, new Date(now.getTime() + backoffSeconds(job.attempts, rand) * 1000).toISOString(), message, now.toISOString()]);
  return "retry";
}

/** Operator action: put a dead/failed job back in the queue with a fresh attempt budget. */
export async function retryJob(db: Database, organizationId: string, jobId: string, now = new Date()): Promise<boolean> {
  const res = await db.query(
    `update scheduled_jobs set status = 'queued', attempts = 0, run_at = $3, last_error = null, locked_by = null, locked_until = null
      where id = $1 and organization_id = $2 and status in ('dead', 'failed')`, [jobId, organizationId, now.toISOString()]);
  if (res.rowCount > 0)
    await db.query("update failed_events set status = 'retried', resolved_at = $3 where organization_id = $1 and payload->>'job_id' = $2 and status = 'dead'", [organizationId, jobId, now.toISOString()]);
  return res.rowCount > 0;
}

export type JobHandler = (ctx: { db: Database; job: JobRow; now: Date; correlationId: string }) => Promise<unknown>;

export interface RunSummary {
  ran: number;
  succeeded: number;
  retried: number;
  dead: number;
  results: { type: JobType; status: "succeeded" | "retry" | "dead"; ms: number }[];
}

/** Runs due jobs until the queue is empty, `maxJobs` is reached, or the time budget is spent. */
export async function runDueJobs(
  db: Database,
  handlers: Partial<Record<JobType, JobHandler>>,
  opts: { workerId?: string; maxJobs?: number; budgetMs?: number; now?: () => Date; jobTypes?: JobType[]; leaseSeconds?: number; organizationId?: string } = {},
): Promise<RunSummary> {
  const workerId = opts.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const clock = opts.now ?? (() => new Date());
  const out: RunSummary = { ran: 0, succeeded: 0, retried: 0, dead: 0, results: [] };

  while (out.ran < (opts.maxJobs ?? 25) && Date.now() - started < (opts.budgetMs ?? 45_000)) {
    const job = await claimJob(db, { workerId, now: clock(), jobTypes: opts.jobTypes, leaseSeconds: opts.leaseSeconds, organizationId: opts.organizationId });
    if (!job) break;
    const t0 = Date.now();
    const log = logger.child({ job: job.id, type: job.job_type, org: job.organization_id, correlation: job.correlation_id, attempt: job.attempts });
    out.ran++;
    const handler = handlers[job.job_type];
    try {
      if (!handler) throw new Error(`No handler registered for ${job.job_type}`);
      const result = await handler({ db, job, now: clock(), correlationId: job.correlation_id ?? job.id });
      await completeJob(db, job, result, clock());
      out.succeeded++;
      out.results.push({ type: job.job_type, status: "succeeded", ms: Date.now() - t0 });
      log.info("job succeeded", { ms: Date.now() - t0 });
    } catch (err) {
      const verdict = await failJob(db, job, err, clock());
      if (verdict === "dead") out.dead++; else out.retried++;
      out.results.push({ type: job.job_type, status: verdict, ms: Date.now() - t0 });
      log.warn("job failed", { verdict, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recurring schedule
// ---------------------------------------------------------------------------

/** Default cadence (minutes). Tune to hosting limits, observed volume and API capabilities. */
export const DEFAULT_SCHEDULE: Partial<Record<JobType, number>> = {
  sync_upcoming_classes: 15, sync_recent_reservations: 15, sync_attendance: 15,
  sync_members: 1440, sync_purchases: 1440,
  reconcile_loyalty: 15, evaluate_member_risk: 1440, evaluate_quiet_classes: 60, evaluate_win_back: 1440, evaluate_freed_spots: 5, process_campaign_queue: 5,
  reconcile_campaign_attribution: 1440, expire_rewards: 1440, generate_daily_metrics: 60, update_wallet_passes: 15,
};

/**
 * Enqueues each recurring job for the current time bucket. The bucket is part of the
 * idempotency key, so calling this every minute (or from several instances) creates each
 * logical run exactly once.
 */
export async function scheduleRecurringJobs(
  db: Database, organizationId: string, now = new Date(), schedule: Partial<Record<JobType, number>> = DEFAULT_SCHEDULE,
  opts: { force?: boolean } = {},
): Promise<number> {
  let created = 0;
  for (const [type, minutes] of Object.entries(schedule) as [JobType, number][]) {
    const bucket = Math.floor(now.getTime() / (minutes * 60_000));
    // A MANUAL "run now" must always run: it gets a unique key instead of the once-per-bucket key (handlers are idempotent,
    // so an extra run is harmless). The periodic cron never forces, so it still creates each logical run exactly once.
    const key = opts.force ? `${type}:${organizationId}:manual:${randomUUID()}` : `${type}:${organizationId}:${bucket}`;
    const r = await enqueueJob(db, { organizationId, jobType: type, idempotencyKey: key, runAt: now });
    if (r.enqueued) created++;
  }
  return created;
}

export async function listJobs(db: Database, organizationId: string, opts: { status?: string; limit?: number } = {}) {
  const { rows } = await db.query<JobRow & { duration_ms: number | null; started_at: Date | null; finished_at: Date | null; created_at: Date; result: unknown }>(
    `select id, organization_id, job_type, idempotency_key, status, payload, run_at, attempts, max_attempts, correlation_id, last_error,
            duration_ms, started_at, finished_at, created_at, result
       from scheduled_jobs where organization_id = $1 and ($2::text is null or status = $2) order by created_at desc limit $3`,
    [organizationId, opts.status ?? null, opts.limit ?? 100]);
  return rows;
}

