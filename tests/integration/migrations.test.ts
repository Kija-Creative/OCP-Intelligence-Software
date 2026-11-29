import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../helpers/db";
import type { Database } from "@/lib/database/types";

let db: Database;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => db.close());

describe("schema", () => {
  it("applies every migration and records them", async () => {
    const { rows } = await db.query<{ name: string }>("select name from schema_migrations order by name");
    expect(rows.map((r) => r.name)).toEqual(
      expect.arrayContaining(["0001_tenancy_and_access.sql", "0006_integration_infra.sql"]),
    );
  });

  it("enables RLS on every tenant-owned table", async () => {
    const { rows } = await db.query<{ table_name: string }>(
      `select c.table_name from information_schema.columns c
         join pg_class k on k.relname = c.table_name and k.relkind = 'r'
         join pg_namespace n on n.oid = k.relnamespace and n.nspname = 'public'
        where c.table_schema = 'public' and c.column_name = 'organization_id' and not k.relrowsecurity`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([]);
  });

  it("every tenant-owned table has an index led by organization_id", async () => {
    const { rows } = await db.query<{ table_name: string }>(
      `select k.relname as table_name
         from pg_class k
         join pg_namespace n on n.oid = k.relnamespace and n.nspname = 'public'
         join pg_attribute oa on oa.attrelid = k.oid and oa.attname = 'organization_id'
        where k.relkind = 'r'
          and not exists (select 1 from pg_index i
                           where i.indrelid = k.oid and i.indkey[0] = oa.attnum)`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([]);
  });
});
