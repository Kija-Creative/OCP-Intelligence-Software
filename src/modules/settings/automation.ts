import type { Database, Queryable } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { DEFAULT_SCHEDULE, retryJob, runDueJobs, scheduleRecurringJobs, type JobHandler, type JobType, type RunSummary } from "@/lib/jobs/queue";
import { requirePermission, SettingsError, type SettingsPrincipal } from "./service";

/**
 * Operator view of the job queue (scheduled_jobs / failed_events) and the two operator actions:
 * "retry a dead job" and "run the scheduler now" (both limited to the signed-in organization).
 */

export type JobDisplayStatus = "succeeded" | "skipped" | "running" | "queued" | "retrying" | "failed" | "dead";

export interface JobView {
  id: string;
  jobType: JobType;
  status: JobDisplayStatus;
  rawStatus: string;
  attempts: number;
  maxAttempts: number;
  durationMs: number | null;
  lastError: string | null;
  correlationId: string | null;
  runAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  /** Why a job reported `{ skipped: true }`: shown instead of a green tick. */
  skipReason: string | null;
  resultSummary: string | null;
}

interface JobDbRow {
  id: string; job_type: JobType; status: string; attempts: number; max_attempts: number; duration_ms: number | null; last_error: string | null;
  correlation_id: string | null; run_at: Date; started_at: Date | null; finished_at: Date | null; created_at: Date; result: unknown;
}

const isSkipped = (result: unknown): result is { skipped: true; reason?: unknown } =>
  Boolean(result) && typeof result === "object" && (result as { skipped?: unknown }).skipped === true;

/** Short, non-sensitive digest of a job result (counts only). */
function summarize(result: unknown): string | null {
  if (!result || typeof result !== "object" || isSkipped(result)) return null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(result as Record<string, unknown>)) {
    if (typeof v === "number" || typeof v === "boolean") parts.push(`${k.replace(/([A-Z])/g, " $1").toLowerCase()}: ${v}`);
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      const inner = Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === "number").map(([a, x]) => `${a} ${x}`);
      if (inner.length) parts.push(`${k}: ${inner.join(", ")}`);
    }
    if (parts.length >= 6) break;
  }
  return parts.length ? parts.join(" · ") : null;
}

export function toJobView(r: JobDbRow): JobView {
  let status: JobDisplayStatus;
  if (r.status === "succeeded") status = isSkipped(r.result) ? "skipped" : "succeeded";
  else if (r.status === "queued") status = r.attempts > 0 ? "retrying" : "queued";
  else status = r.status as JobDisplayStatus;
  return {
    id: r.id, jobType: r.job_type, status, rawStatus: r.status, attempts: r.attempts, maxAttempts: r.max_attempts, durationMs: r.duration_ms,
    lastError: r.last_error, correlationId: r.correlation_id, runAt: r.run_at, startedAt: r.started_at, finishedAt: r.finished_at, createdAt: r.created_at,
    skipReason: isSkipped(r.result) ? (typeof r.result.reason === "string" ? r.result.reason : "Reported as skipped") : null,
    resultSummary: summarize(r.result),
  };
}

const COLS = "id, job_type, status, attempts, max_attempts, duration_ms, last_error, correlation_id, run_at, started_at, finished_at, created_at, result";

export async function loadJobDashboard(q: Queryable, orgId: string, opts: { recentLimit?: number } = {}) {
  const latest = await q.query<JobDbRow>(
    `select distinct on (job_type) ${COLS} from scheduled_jobs where organization_id = $1 order by job_type, created_at desc`, [orgId]);
  const recent = await q.query<JobDbRow>(
    `select ${COLS} from scheduled_jobs where organization_id = $1 order by created_at desc limit $2`, [orgId, opts.recentLimit ?? 40]);
  const dead = await q.query<JobDbRow>(
    `select ${COLS} from scheduled_jobs where organization_id = $1 and status in ('dead', 'failed') order by created_at desc limit 50`, [orgId]);
  const counts = await q.query<{ status: string; n: number }>(
    "select status, count(*)::int n from scheduled_jobs where organization_id = $1 group by status", [orgId]);
  return {
    latest: new Map(latest.rows.map((r) => [r.job_type, toJobView(r)] as const)),
    recent: recent.rows.map(toJobView),
    dead: dead.rows.map(toJobView),
    counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) as Record<string, number>,
  };
}

export interface FailedEventView {
  id: string; source: string; eventType: string; error: string; attempts: number; status: string; createdAt: Date; resolvedAt: Date | null;
  jobId: string | null; correlationId: string | null;
}

/** The payload is intentionally NOT selected (it can hold personal data). Only the job id and correlation id are extracted. */
export async function loadFailedEvents(q: Queryable, orgId: string, limit = 50): Promise<FailedEventView[]> {
  const { rows } = await q.query<{
    id: string; source: string; event_type: string; error: string; attempts: number; status: string; created_at: Date; resolved_at: Date | null; job_id: string | null; correlation_id: string | null;
  }>(
    `select id, source, event_type, error, attempts, status, created_at, resolved_at, payload->>'job_id' as job_id, payload->>'correlation_id' as correlation_id
       from failed_events where organization_id = $1 order by created_at desc limit $2`, [orgId, limit]);
  return rows.map((r) => ({ id: r.id, source: r.source, eventType: r.event_type, error: r.error, attempts: r.attempts, status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at, jobId: r.job_id, correlationId: r.correlation_id }));
}

/** Plain-English cadence for DEFAULT_SCHEDULE minutes. */
export function describeCadence(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "daily" : `every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "hourly" : `every ${minutes / 60} hours`;
  return `every ${minutes} minutes`;
}

export const recurringSchedule = (): { jobType: JobType; minutes: number; cadence: string }[] =>
  (Object.entries(DEFAULT_SCHEDULE) as [JobType, number][]).map(([jobType, minutes]) => ({ jobType, minutes, cadence: describeCadence(minutes) }));

// ---------------------------------------------------------------------------
// Operator actions
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Puts one dead/failed job of THIS organization back in the queue with a fresh attempt budget. */
export async function retryDeadJob(db: Database, p: SettingsPrincipal, jobId: string, now = new Date()): Promise<{ retried: boolean }> {
  requirePermission(p, "settings.manage");
  if (!UUID.test(jobId)) throw new SettingsError("invalid", "Invalid job id");
  const job = await db.query<{ job_type: string }>("select job_type from scheduled_jobs where id = $1 and organization_id = $2", [jobId, p.orgId]);
  if (!job.rows[0]) throw new SettingsError("not_found", "Job not found");
  const retried = await retryJob(db, p.orgId, jobId, now);
  if (retried)
    await audit(db, { organizationId: p.orgId, actor: { kind: "staff", userId: p.userId }, action: "job.retried", entityType: "scheduled_job", entityId: jobId, metadata: { job_type: job.rows[0].job_type } });
  return { retried };
}

export interface SchedulerRunReport extends RunSummary {
  scheduled: number;
  /** Jobs that finished but reported `{ skipped: true }` (they did not do their work). */
  skipped: { jobType: JobType; reason: string }[];
}

/**
 * "Run scheduler now": enqueues this organization's recurring jobs for the current time bucket
 * (idempotent: calling it twice in one bucket creates nothing new) and runs due jobs belonging to
 * THIS organization only (never another tenant's work).
 */
export async function runSchedulerNow(
  db: Database, p: SettingsPrincipal, deps: { handlers: Partial<Record<JobType, JobHandler>>; now?: () => Date; maxJobs?: number; budgetMs?: number },
): Promise<SchedulerRunReport> {
  requirePermission(p, "settings.manage");
  const clock = deps.now ?? (() => new Date());
  const startedAt = clock();
  const scheduled = await scheduleRecurringJobs(db, p.orgId, startedAt, undefined, { force: true }); // "run now" must always run
  const summary = await runDueJobs(db, deps.handlers, {
    organizationId: p.orgId, maxJobs: deps.maxJobs ?? 30, budgetMs: deps.budgetMs ?? 30_000, now: clock, workerId: `dashboard-${p.userId.slice(0, 8)}`,
  });
  const finished = await db.query<{ job_type: JobType; result: unknown }>(
    "select job_type, result from scheduled_jobs where organization_id = $1 and status = 'succeeded' and finished_at >= $2", [p.orgId, startedAt.toISOString()]);
  const skipped = finished.rows.filter((r) => isSkipped(r.result)).map((r) => ({
    jobType: r.job_type, reason: typeof (r.result as { reason?: unknown }).reason === "string" ? (r.result as { reason: string }).reason : "Reported as skipped",
  }));
  await audit(db, {
    organizationId: p.orgId, actor: { kind: "staff", userId: p.userId }, action: "scheduler.run_now", entityType: "organization", entityId: p.orgId,
    metadata: { scheduled, ran: summary.ran, succeeded: summary.succeeded, retried: summary.retried, dead: summary.dead, skipped: skipped.length },
  });
  return { ...summary, scheduled, skipped };
}
