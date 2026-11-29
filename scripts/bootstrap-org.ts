/**
 * Creates a new tenant organization (production first-run, or a future customer).
 *
 *   npm run org:create -- --slug oak-cliff-pilates --name "Oak Cliff Pilates" \
 *       --owner-user-id <supabase auth user uuid> --owner-email owner@example.com --owner-name "Owner Name"
 *
 * The owner must already exist in Supabase Auth (invite them from the Supabase dashboard first).
 * Requires DATABASE_URL. Never run against a database you have not backed up.
 */
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { bootstrapOrganization, bootstrapSchema } from "@/modules/organizations/bootstrap";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  if (!getEnv().DATABASE_URL) {
    console.error("DATABASE_URL is not set: refusing to create an organization in the throwaway demo database.");
    process.exit(1);
  }
  const input = bootstrapSchema.safeParse({
    slug: arg("slug"), name: arg("name"), timezone: arg("timezone") ?? "America/Chicago", ownerUserId: arg("owner-user-id"),
    ownerEmail: arg("owner-email"), ownerName: arg("owner-name"), supportEmail: arg("support-email"), shortName: arg("short-name"),
  });
  if (!input.success) {
    console.error("Invalid arguments:\n" + input.error.issues.map((e) => `  --${String(e.path[0])}: ${e.message}`).join("\n"));
    process.exit(1);
  }
  const db = await getDb();
  const out = await bootstrapOrganization(db, input.data);
  console.log(`Created organization ${input.data.slug} (${out.organizationId}). The loyalty program is a DRAFT; review it in the dashboard before activating.`);
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
