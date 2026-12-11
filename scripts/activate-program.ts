/**
 * Takes the draft loyalty program live with real rewards and published terms (do this before sharing the enrollment link).
 *
 *   npm run program:activate -- --org oak-cliff-pilates --terms "Earn one stamp for each class you attend..." \
 *       --reward5 "Free grip socks" --cost5 650 \
 *       --reward10 "Free private session" --cost10 6000 --staff10
 *
 * --costN is the real cost to the studio in cents (optional, can be edited later). --staffN marks a reward that staff must grant
 * in the booking system (class or session credits). Requires DATABASE_URL.
 */
import "./quiet-logs";
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { activateProgram, activateProgramSchema } from "@/modules/organizations/program";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const flag = (n: string) => process.argv.includes(`--${n}`);

async function main() {
  if (!getEnv().DATABASE_URL) { console.error("DATABASE_URL is not set."); process.exit(1); }
  const rewards = [5, 10].filter((m) => arg(`reward${m}`)).map((m) => ({
    milestone: m, name: arg(`reward${m}`)!, costCents: Number(arg(`cost${m}`) ?? 0), requiresStaff: flag(`staff${m}`),
  }));
  const p = activateProgramSchema.safeParse({ organizationSlug: arg("org"), terms: arg("terms"), rewards });
  if (!p.success) { console.error("Invalid arguments:\n" + p.error.issues.map((e) => `  ${e.path.join(".") || "(input)"}: ${e.message}`).join("\n")); process.exit(1); }
  const db = await getDb();
  const out = await activateProgram(db, p.data);
  console.log(`Program is live with ${out.rewards} reward(s). Review it in the dashboard (Loyalty → Program settings), then share the enrollment link.`);
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
