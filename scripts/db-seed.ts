/* Seeds the synthetic DEMO dataset. Development / isolated demo environments only. */
import { getDb, closeDb } from "@/lib/database";
import { canResetDemo, getEnv } from "@/config/env";
import { seedDemoDataset } from "@/lib/seed";

async function main() {
  const env = getEnv();
  if (!canResetDemo(env)) {
    console.error("Refusing to seed: not a development environment (set ALLOW_DEMO_RESET=true for an isolated demo deployment).");
    process.exit(1);
  }
  if (env.DATABASE_URL && !/localhost|127\.0\.0\.1|demo/i.test(env.DATABASE_URL) && process.env.CONFIRM_SEED_REMOTE !== "yes") {
    console.error("DATABASE_URL points at a remote database. Set CONFIRM_SEED_REMOTE=yes to seed synthetic data there. Never seed production.");
    process.exit(1);
  }
  const db = await getDb();
  const existing = await db.query<{ n: number }>("select count(*)::int as n from organizations where is_demo");
  if (existing.rows[0].n > 0) {
    console.log("Demo organization already present. Run `npm run db:reset` to rebuild it.");
    await closeDb();
    return;
  }
  const t0 = Date.now();
  const res = await seedDemoDataset(db, { now: new Date() });
  console.log(JSON.stringify({ seconds: (Date.now() - t0) / 1000, counts: res.counts, loyalty: res.loyalty }, null, 2));
  await closeDb();
}
main().catch((e) => { console.error(e); process.exit(1); });
