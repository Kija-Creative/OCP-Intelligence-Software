import type { Queryable } from "./types";

/**
 * Multi-row parameterized INSERT in bounded chunks. Identifiers come from code, never
 * from user input; values are always bound parameters.
 */
export async function bulkInsert(
  tx: Queryable,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  opts: { onConflict?: string; casts?: Record<string, string> } = {},
): Promise<number> {
  if (rows.length === 0) return 0;
  if (!/^[a-z_][a-z0-9_]*$/.test(table) || columns.some((c) => !/^[a-z_][a-z0-9_]*$/.test(c))) {
    throw new Error("bulkInsert: invalid identifier");
  }
  const chunk = Math.max(1, Math.floor(30_000 / columns.length));
  let inserted = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const tuples = slice.map((row) => {
      const ph = row.map((v, ci) => {
        params.push(v);
        const cast = opts.casts?.[columns[ci]];
        return `$${params.length}${cast ? `::${cast}` : ""}`;
      });
      return `(${ph.join(",")})`;
    });
    const res = await tx.query(
      `insert into ${table} (${columns.join(",")}) values ${tuples.join(",")} ${opts.onConflict ?? ""}`,
      params,
    );
    inserted += res.rowCount;
  }
  return inserted;
}
