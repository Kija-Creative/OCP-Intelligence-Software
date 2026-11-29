import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Database } from "./types";

export interface MigrateOptions {
  /** Directory holding NNNN_name.sql files. */
  migrationsDir?: string;
  /** Directory with the Supabase compatibility shim (non-Supabase targets only). */
  shimDir?: string;
  /** True when the target is a real Supabase project (never apply the shim). */
  isSupabase?: boolean;
}

const root = () => process.cwd();

/**
 * Applies pending migrations in lexical order, each inside its own transaction,
 * recording them in schema_migrations. Idempotent and safe to re-run.
 */
export async function migrate(db: Database, opts: MigrateOptions = {}): Promise<string[]> {
  const migrationsDir = opts.migrationsDir ?? path.join(root(), "supabase", "migrations");
  const shimDir = opts.shimDir ?? path.join(root(), "supabase", "local");

  await db.exec(`create table if not exists public.schema_migrations (
    name text primary key, applied_at timestamptz not null default now())`);

  if (!opts.isSupabase) {
    const shim = await readFile(path.join(shimDir, "00_supabase_shim.sql"), "utf8");
    await db.exec(shim); // idempotent by construction
  }

  const applied = new Set(
    (await db.query<{ name: string }>("select name from public.schema_migrations")).rows.map((r) => r.name),
  );
  const files = (await readdir(migrationsDir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const ran: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(migrationsDir, file), "utf8");
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("insert into public.schema_migrations (name) values ($1)", [file]);
    });
    ran.push(file);
  }
  return ran;
}
