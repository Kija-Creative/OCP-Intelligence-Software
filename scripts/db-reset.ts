/* Drops the local DEMO database and reseeds it. Development environments only. */
import { rmSync } from "node:fs";
import path from "node:path";
import { canResetDemo, getEnv } from "@/config/env";

async function main() {
  const env = getEnv();
  if (!canResetDemo(env) || env.DATABASE_URL) {
    console.error("Refusing to reset: only the embedded local demo database in a development environment can be reset.");
    process.exit(1);
  }
  rmSync(process.env.PGLITE_DATA_DIR ?? path.join(process.cwd(), ".pglite"), { recursive: true, force: true });
  await import("./db-seed");
}
main().catch((e) => { console.error(e); process.exit(1); });
