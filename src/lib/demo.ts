import { getDb } from "@/lib/database";
import { canResetDemo, isDemoData } from "@/config/env";
import { seedDemoDataset } from "@/lib/seed";
import { logger } from "@/lib/logging/logger";

/**
 * Lazily prepares the embedded demo database: migrates (done by getDb) and seeds the
 * synthetic dataset once per process. Only ever runs against the embedded PGlite demo
 * database in development or an isolated demo deployment, never against DATABASE_URL.
 */
const g = globalThis as unknown as { __ocpDemoReady?: Promise<void> };

export function ensureDemoReady(): Promise<void> {
  if (!isDemoData()) return Promise.resolve();
  return (g.__ocpDemoReady ??= (async () => {
    const db = await getDb();
    const { rows } = await db.query<{ n: number }>("select count(*)::int n from organizations where is_demo");
    if (rows[0].n > 0) return;
    if (!canResetDemo()) {
      logger.warn("demo database is empty and seeding is not permitted in this environment");
      return;
    }
    const t0 = Date.now();
    await seedDemoDataset(db, { now: new Date() });
    logger.info("demo dataset seeded", { seconds: Math.round((Date.now() - t0) / 100) / 10 });
  })().catch((e) => {
    g.__ocpDemoReady = undefined;
    throw e;
  }));
}
