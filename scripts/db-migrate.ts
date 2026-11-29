/* Applies pending SQL migrations to the configured database. */
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { migrate } from "@/lib/database/migrate";

async function main() {
  const env = getEnv();
  const db = await getDb(); // PGlite path already migrates on open
  const isSupabase = Boolean(env.DATABASE_URL && /supabase\.(co|com)/.test(env.DATABASE_URL));
  const ran = await migrate(db, { isSupabase });
  console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Database is up to date.");
  await closeDb();
}
main().catch((e) => { console.error(e); process.exit(1); });
