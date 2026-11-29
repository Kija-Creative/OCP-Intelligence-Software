import { randomBytes } from "node:crypto";
import { openPglite, openPg } from "@/lib/database/drivers";
import { migrate } from "@/lib/database/migrate";
import type { Database } from "@/lib/database/types";

/**
 * Fresh, fully migrated database for a test file.
 *  - default: embedded PGlite (real Postgres, in-process, zero setup). Single connection,
 *    so concurrency tests are serialised and prove logic, not true parallelism.
 *  - TEST_DATABASE_URL: a real Postgres server. A throwaway database is created per call
 *    (and dropped on close), so test files can run in parallel and concurrency tests race
 *    over genuinely separate connections.
 */
export async function createTestDb(): Promise<Database> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const db = await openPglite();
    await migrate(db);
    return db;
  }
  const name = `ocp_test_${randomBytes(6).toString("hex")}`;
  const admin = openPg(url, { max: 1 });
  await admin.query(`create database ${name}`);
  await admin.close();

  const u = new URL(url);
  u.pathname = `/${name}`;
  const db = openPg(u.toString(), { max: 10 });
  await migrate(db);
  const close = db.close.bind(db);
  return {
    ...db,
    async close() {
      await close();
      const a = openPg(url, { max: 1 });
      await a.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
      await a.close();
    },
  };
}
