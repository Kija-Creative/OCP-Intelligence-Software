/**
 * Switches email (resend) or SMS (twilio) between mock and live for one organization.
 *   npm run messaging:set -- --org oak-cliff-pilates --provider resend --mode live
 * Going live ALSO needs MESSAGING_ENABLED=true and the provider's credentials in the deployment's environment variables.
 * Promotional messages additionally need the organization's promotional-sending switch (Settings). Requires DATABASE_URL.
 */
import "./quiet-logs";
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { setConnectionSchema, setMessagingConnection } from "@/modules/organizations/connections";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };

async function main() {
  if (!getEnv().DATABASE_URL) { console.error("DATABASE_URL is not set."); process.exit(1); }
  const p = setConnectionSchema.safeParse({ organizationSlug: arg("org"), provider: arg("provider"), mode: arg("mode") });
  if (!p.success) { console.error("Usage: npm run messaging:set -- --org <slug> --provider resend|twilio --mode live|mock\n" + p.error.issues.map((e) => `  --${String(e.path[0])}: ${e.message}`).join("\n")); process.exit(1); }
  const db = await getDb();
  const r = await setMessagingConnection(db, p.data);
  console.log(`${r.provider} is now ${r.mode.toUpperCase()} (${r.status}).`);
  if (r.mode === "live") console.log("Remember: MESSAGING_ENABLED=true and the provider's keys must also be set in the deployment, and promotional sending stays off until an administrator switches it on in Settings.");
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
