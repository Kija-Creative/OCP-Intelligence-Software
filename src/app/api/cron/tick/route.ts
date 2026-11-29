import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { safeEqual } from "@/lib/security/crypto";
import { ensureDemoReady } from "@/lib/demo";
import { runDueJobs, scheduleRecurringJobs } from "@/lib/jobs/queue";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { logger } from "@/lib/logging/logger";

export const maxDuration = 60;

/**
 * Scheduler tick. Vercel Cron (or any external scheduler) calls this with
 * `Authorization: Bearer $CRON_SECRET`. It enqueues each recurring job once per time bucket
 * for every active organization, then runs due jobs inside a bounded time budget. Work that
 * does not finish stays queued (leases expire, nothing is dropped) and is picked up next tick.
 * Fails CLOSED: with CRON_SECRET unset every request is rejected.
 */
export async function GET(request: NextRequest) {
  const secret = getEnv().CRON_SECRET;
  if (!secret) return NextResponse.json({ error: "Scheduler is not configured" }, { status: 503 });
  const supplied = request.headers.get("authorization") ?? "";
  if (!safeEqual(supplied, `Bearer ${secret}`)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  await ensureDemoReady();
  const db = await getDb();
  const orgs = await db.query<{ id: string }>("select id from organizations where status = 'active'");
  let scheduled = 0;
  for (const o of orgs.rows) scheduled += await scheduleRecurringJobs(db, o.id);
  const summary = await runDueJobs(db, JOB_HANDLERS, { budgetMs: 45_000, maxJobs: 40 });
  logger.info("scheduler tick", { orgs: orgs.rowCount, scheduled, ran: summary.ran, dead: summary.dead });
  return NextResponse.json({ scheduled, ...summary }, { headers: { "Cache-Control": "no-store" } });
}
