/**
 * Minimal database abstraction shared by the production `pg` driver (Supabase /
 * Postgres) and the embedded PGlite driver used for zero-config demo mode, local
 * development and fast tests. Both are real PostgreSQL, so the same SQL, RLS
 * policies and constraints run everywhere.
 */
export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Executes a multi-statement script (migrations, test fixtures). No parameters. */
  exec(sql: string): Promise<void>;
}

export interface Database extends Queryable {
  readonly driver: "pg" | "pglite";
  /** Runs `fn` in a single transaction; rolls back if it throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Postgres type OIDs normalised identically by both drivers. */
export const OID = { INT8: 20, DATE: 1082, NUMERIC: 1700 } as const;
