import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { enqueueJob, runDueJobs, type JobType } from "@/lib/jobs/queue";
import { CsvImportProvider } from "@/modules/arketa/csv";
import { canonicalCsvMapping } from "@/modules/arketa/mapping";
import { runSync, SYNC_ORDER } from "@/modules/arketa/sync";
import type { Resource } from "@/modules/arketa/types";

/**
 * Loads an authorised export of studio data (see docs/CSV_FORMATS.md) into ONE organization, using the same validation
 * and idempotent upserts as the live sync. Safe to repeat: rows are matched on (organization, source "csv", external id).
 *
 * Privacy by construction: a reservation or purchase that refers to a client who is not in clients.csv is REJECTED, not
 * imported. A beta therefore only ever holds the people listed in clients.csv, and only they can enrol.
 */
export interface CsvImportOptions {
  organizationSlug: string;
  files: Partial<Record<Resource, string>>;
  /** Treat every reservation row marked checked_in as a verified check-in (the studio's own front-desk check-in). Default false. */
  checkedInMeansVerified?: boolean;
  now?: Date;
}

export interface CsvImportReport {
  organizationId: string;
  resources: { resource: Resource; fetched: number; upserted: number; rejected: number; rejectedSamples: string[] }[];
  complete: boolean;
  failed: { resource: Resource; error: string }[];
}

export async function importCsvFiles(db: Database, o: CsvImportOptions): Promise<CsvImportReport> {
  const now = o.now ?? new Date();
  const org = await db.query<{ id: string; is_demo: boolean }>("select id, is_demo from organizations where slug = $1", [o.organizationSlug]);
  if (!org.rows[0]) throw new Error(`No organization with slug "${o.organizationSlug}"`);
  if (org.rows[0].is_demo) throw new Error("Refusing to import real data into a demonstration organization");
  const orgId = org.rows[0].id;
  if (Object.keys(o.files).length === 0) throw new Error("No CSV files were supplied");

  const conn = await db.query<{ id: string }>(
    `insert into integration_connections (organization_id, provider, mode, status) values ($1,'csv','live','connected')
     on conflict (organization_id, provider) do update set mode = 'live', status = 'connected' returning id`, [orgId]);

  const started = (await db.query<{ t: Date }>("select now() as t")).rows[0].t;
  const mapping = canonicalCsvMapping();
  if (o.checkedInMeansVerified && mapping.reservations) {
    // The studio's own front-desk check-in is the proof. Drop the per-row column so the administrator constant applies.
    const fields = { ...mapping.reservations.fields };
    delete fields.attendanceVerified;
    mapping.reservations = { ...mapping.reservations, fields, constants: { ...mapping.reservations.constants, attendanceVerified: true } };
  }
  const provider = new CsvImportProvider(o.files, mapping);

  const run = await runSync(db, {
    organizationId: orgId, connectionId: conn.rows[0].id, provider, now, maxPagesPerResource: 2000,
    resources: SYNC_ORDER.filter((r) => o.files[r] !== undefined),
    lookbackDays: 36_500, lookaheadDays: 36_500, // a file is a file: import everything in it
  });
  await audit(db, { organizationId: orgId, actor: SYSTEM, action: "csv.imported", entityType: "organization", entityId: orgId, metadata: { files: Object.keys(o.files), verified_checkins: Boolean(o.checkedInMeansVerified) } });

  // Rejected rows are recorded (with a reason, never the raw row) in failed_events: show a few so the operator can fix the file.
  const bad = await db.query<{ event_type: string; error: string }>(
    "select event_type, error from failed_events where organization_id = $1 and source = 'csv' and created_at >= $2 order by created_at limit 200", [orgId, started]);
  const samples = (r: Resource) => bad.rows.filter((x) => x.event_type === `sync_${r}`).slice(0, 5).map((x) => x.error);
  return {
    organizationId: orgId,
    resources: run.results.map((r) => ({ resource: r.resource, fetched: r.fetched, upserted: r.upserted, rejected: r.rejected, rejectedSamples: samples(r.resource) })),
    complete: !run.incomplete, failed: run.failedResources,
  };
}

/** After an import: turn verified check-ins into stamps and refresh member risk and occupancy, exactly as the scheduler would. */
export async function finishImport(db: Database, organizationId: string, now = new Date()): Promise<{ ran: number; succeeded: number; dead: number }> {
  const types: JobType[] = ["reconcile_loyalty", "evaluate_member_risk", "generate_daily_metrics"];
  const stamp = now.getTime();
  for (const t of types) await enqueueJob(db, { organizationId, jobType: t, idempotencyKey: `${t}:${organizationId}:import:${stamp}`, runAt: now });
  const s = await runDueJobs(db, JOB_HANDLERS, { organizationId, jobTypes: types, maxJobs: 10, budgetMs: 120_000, now: () => now });
  return { ran: s.ran, succeeded: s.succeeded, dead: s.dead };
}
