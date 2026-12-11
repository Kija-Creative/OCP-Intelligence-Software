/**
 * Runs the scheduler once for every active organization (what /api/cron/tick does), for a worker host or a manual run.
 *   npm run job:run
 */
import { getDb, closeDb } from "@/lib/database";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { runDueJobs, scheduleRecurringJobs } from "@/lib/jobs/queue";

async function main() {
  const db = await getDb();
  const orgs = await db.query<{ id: string }>("select id from organizations where status = 'active'");
  let scheduled = 0;
  for (const o of orgs.rows) scheduled += await scheduleRecurringJobs(db, o.id);
  const s = await runDueJobs(db, JOB_HANDLERS, { budgetMs: 120_000, maxJobs: 100 });
  console.log(`${orgs.rowCount} organization(s), ${scheduled} job(s) scheduled, ${s.ran} ran: ${s.succeeded} succeeded, ${s.retried} will retry, ${s.dead} failed.`);
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
