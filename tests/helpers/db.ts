import { openPglite, openPg } from "@/lib/database/drivers";
import { migrate } from "@/lib/database/migrate";
import type { Database } from "@/lib/database/types";

/**
 * Fresh, fully migrated database for a test file.
 *  - default: embedded PGlite (real Postgres, in-process, no setup)
 *  - TEST_DATABASE_URL: a throwaway real Postgres; the public/auth/app schemas are
 *    dropped first. Use this to exercise genuinely concurrent connections.
 */
export async function createTestDb(): Promise<Database> {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const db = openPg(url, { max: 8 });
    await db.exec(`drop schema if exists public cascade; drop schema if exists app cascade;
                   drop schema if exists auth cascade; create schema public;`);
    await migrate(db);
    return db;
  }
  const db = await openPglite();
  await migrate(db);
  return db;
}
