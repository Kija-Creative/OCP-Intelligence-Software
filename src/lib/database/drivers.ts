import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { OID, type Database, type Queryable, type QueryResult } from "./types";

const toNumber = (v: string) => Number(v);
const identity = (v: string) => v;

/** Opens an embedded PGlite database (in-memory unless `dataDir` is given). */
export async function openPglite(dataDir?: string): Promise<Database> {
  const client = new PGlite(dataDir, {
    parsers: { [OID.INT8]: toNumber, [OID.NUMERIC]: toNumber, [OID.DATE]: identity },
  });
  await client.waitReady;

  const wrap = (q: { query: PGlite["query"]; exec: PGlite["exec"] }): Queryable => ({
    async query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      const res = await q.query<T>(text, params as unknown[] | undefined);
      // PGlite reports affectedRows = 0 for SELECT; `pg` reports the row count. Normalise to the pg meaning.
      return { rows: res.rows, rowCount: res.affectedRows && res.affectedRows > 0 ? res.affectedRows : res.rows.length };
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });

  return {
    driver: "pglite",
    ...wrap(client),
    transaction: (fn) => client.transaction((tx) => fn(wrap(tx as unknown as PGlite))),
    close: () => client.close(),
  };
}

/** Opens a pooled connection to a real PostgreSQL server (Supabase, CI, local). */
export function openPg(connectionString: string, opts: { max?: number } = {}): Database {
  const types = {
    getTypeParser: (oid: number, format?: "text" | "binary") => {
      if (oid === OID.INT8 || oid === OID.NUMERIC) return toNumber;
      if (oid === OID.DATE) return identity;
      return pg.types.getTypeParser(oid, format as "text");
    },
  };
  const ssl = /sslmode=disable|localhost|127\.0\.0\.1/.test(connectionString)
    ? undefined
    : { rejectUnauthorized: true };
  const pool = new pg.Pool({ connectionString, max: opts.max ?? 10, types, ssl });

  const wrap = (q: { query: (t: string, p?: unknown[]) => Promise<pg.QueryResult> }): Queryable => ({
    async query<T>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
      const res = await q.query(text, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async exec(sql: string) {
      await q.query(sql);
    },
  });

  return {
    driver: "pg",
    ...wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(wrap(client));
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
