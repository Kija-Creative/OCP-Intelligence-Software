/**
 * Loads an authorised export into one organization (the beta cohort), then credits stamps and refreshes risk and occupancy.
 *
 *   npm run import:csv -- --org oak-cliff-pilates --dir C:\path\to\export [--checked-in-means-verified]
 *
 * The folder holds any of: locations.csv rooms.csv clients.csv classes.csv reservations.csv memberships.csv purchases.csv
 * (formats: docs/CSV_FORMATS.md). Requires DATABASE_URL. Only people listed in clients.csv are imported: reservations and
 * purchases for anyone else are rejected, so the beta holds exactly the members you chose.
 */
import "./quiet-logs";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { importCsvFiles, finishImport } from "@/modules/organizations/csv-import";
import { SYNC_ORDER } from "@/modules/arketa/sync";
import type { Resource } from "@/modules/arketa/types";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const flag = (n: string) => process.argv.includes(`--${n}`);

async function main() {
  if (!getEnv().DATABASE_URL) { console.error("DATABASE_URL is not set: refusing to import into the throwaway demo database."); process.exit(1); }
  const org = arg("org"); const dir = arg("dir");
  if (!org || !dir) { console.error("Usage: npm run import:csv -- --org <slug> --dir <folder> [--checked-in-means-verified]"); process.exit(1); }
  const files: Partial<Record<Resource, string>> = {};
  for (const r of SYNC_ORDER) { const p = join(dir, `${r}.csv`); if (existsSync(p)) files[r] = readFileSync(p, "utf8"); }
  if (Object.keys(files).length === 0) { console.error(`No ${SYNC_ORDER.map((r) => r + ".csv").join(" / ")} found in ${dir}`); process.exit(1); }

  const db = await getDb();
  const report = await importCsvFiles(db, { organizationSlug: org, files, checkedInMeansVerified: flag("checked-in-means-verified") });
  for (const r of report.resources) {
    console.log(`${r.resource.padEnd(12)} read ${r.fetched}, saved ${r.upserted}, rejected ${r.rejected}`);
    for (const why of r.rejectedSamples) console.log(`    e.g. ${why}`);
  }
  for (const f of report.failed) console.log(`FAILED ${f.resource}: ${f.error}`);
  const post = await finishImport(db, report.organizationId);
  console.log(`Then ran ${post.ran} follow-up job(s): ${post.succeeded} succeeded, ${post.dead} failed.`);
  if (!report.complete) console.log("Some files did not finish importing. Fix the messages above and run the command again (it is safe to repeat).");
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
