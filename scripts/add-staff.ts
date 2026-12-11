/**
 * Links a Supabase Auth login to an organization as staff.
 *
 *   npm run staff:add -- --org oak-cliff-pilates --user-id <supabase user uuid> --email a@b.com --name "Jane Doe" \
 *       --role front_desk --studios studio-a,studio-b
 *
 * Roles: org_admin, studio_manager, front_desk, analyst. studio_manager and front_desk need --studios (studio slugs).
 * Invite the person in the Supabase dashboard first (Authentication > Users). Requires DATABASE_URL.
 */
import "./quiet-logs";
import { getDb, closeDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { addStaffMember, addStaffSchema } from "@/modules/organizations/staff";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };

async function main() {
  if (!getEnv().DATABASE_URL) { console.error("DATABASE_URL is not set."); process.exit(1); }
  const parsed = addStaffSchema.safeParse({
    organizationSlug: arg("org"), userId: arg("user-id"), email: arg("email"), fullName: arg("name"), role: arg("role"),
    studioSlugs: (arg("studios") ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  });
  if (!parsed.success) { console.error("Invalid arguments:\n" + parsed.error.issues.map((e) => `  --${String(e.path[0])}: ${e.message}`).join("\n")); process.exit(1); }
  const db = await getDb();
  const out = await addStaffMember(db, parsed.data);
  console.log(`Added ${parsed.data.email} as ${parsed.data.role}${out.studios.length ? ` for ${out.studios.join(", ")}` : " (all studios)"}.`);
  await closeDb();
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
