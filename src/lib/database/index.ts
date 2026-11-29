import path from "node:path";
import { getEnv, isDemoData } from "@/config/env";
import { openPg, openPglite } from "./drivers";
import { migrate } from "./migrate";
import type { Database } from "./types";

/**
 * Process-wide database singleton.
 *  - DATABASE_URL set  -> pooled `pg` connection to Supabase / Postgres.
 *  - otherwise         -> embedded PGlite demo database (in-memory, or persisted under
 *                         PGLITE_DATA_DIR / .pglite in local development).
 * The instance is cached on globalThis so Next.js dev hot-reload and module
 * duplication never open a second database.
 */
const g = globalThis as unknown as { __ocpDb?: Promise<Database> };

export function getDb(): Promise<Database> {
  if (!g.__ocpDb) {
    g.__ocpDb = (async () => {
      const env = getEnv();
      if (env.DATABASE_URL) return openPg(env.DATABASE_URL);
      const dir = process.env.PGLITE_DATA_DIR ?? (env.appEnv === "development" ? path.join(/* turbopackIgnore: true */ process.cwd(), ".pglite") : undefined);
      const db = await openPglite(dir);
      await migrate(db);
      return db;
    })();
    g.__ocpDb.catch(() => {
      g.__ocpDb = undefined;
    });
  }
  return g.__ocpDb;
}

export async function closeDb() {
  if (g.__ocpDb) {
    const db = await g.__ocpDb;
    g.__ocpDb = undefined;
    await db.close();
  }
}

export { isDemoData };
export type { Database, Queryable } from "./types";
